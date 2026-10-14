import cron from "node-cron";
import { app } from "../app.js";
import { SLACK_USER_ID } from "../config/env.js";
import { readRangesRaw, type RawCell } from "../data-sources/google-sheets.js";

/**
 * 口コミ獲得SMS（review-sms / GAS）の死活監視（8:00〜21:45 の15分ごと）。
 *
 * GAS は 10 分ごとに「RF-TC-エンドユーザー管理 / SMS設定」G1:H2 へ最終実行と結果を書くが、
 * 書くだけで誰にも知らせない。2026-08-10〜10-13 はメディア4uのアカウント停止（401）で
 * 約2か月サイレントに止まり、有効通話 1,844 件が未送信のまま窓の外へ出た。その再発防止。
 *
 * GAS とは別の場所（Railway）から見るので、トリガー消失・認証切れなど GAS ごと止まった場合も拾える。
 * 検知するもの:
 *   - 最終実行が送信時間帯に STALE_MINUTES 以上更新されない（GAS は時間帯外では何も書かない＝夜は判定しない）
 *   - 結果欄が OK 以外（ERROR / BLOCKED / STOP）
 *   - 送信予定時刻を送信時間帯で OVERDUE_GRACE_MINUTES 以上過ぎても 1回目が空欄の通話
 *     （401 以外の API エラーは行が ERROR になるだけで結果欄は OK のまま、のような穴も最終的にここで拾う）
 *   - 送信窓内で ERROR の行、SENDING のまま残った行（送信結果不明）
 * 一過性の揺れで鳴らさないよう、2回連続で観測したものだけ通知する。
 * 状態はプロセス内だけで持つ（Neon を15分ごとに起こさないため）。再デプロイ直後は継続中の問題を1回だけ再通知しうる。
 */

const MGMT_SS_ID = "1FzjT9eeQZPwtipjyci9fmIiLsqW5oMsiabIAk3F6YwU"; // RF-TC-エンドユーザー管理
const SHEET_URL = `https://docs.google.com/spreadsheets/d/${MGMT_SS_ID}/edit`;
const SCRIPT_URL =
  "https://script.google.com/d/1wK2t-izd1Ncid9GowU1D8Q9mDphVwJ-Yn15xmlphv6PG4VBHZ5qA00ZA/edit";
const CONFIG_RANGE = "'SMS設定'!A2:B30";
const MONITOR_RANGE = "'SMS設定'!G1:H2";
const BUSINESS_RANGE = "'SMS設定'!E2:E200";
const LOG_SHEET = "'SMS電話ログ'";
const LOG_TAIL_ROWS = 800; // 追記型なので送信窓（最大96時間）の行は末尾に固まっている

const STALE_MINUTES = 35; // GAS は10分ごと。3回分抜けたら異常
const OVERDUE_GRACE_MINUTES = 40; // MAX_PER_RUN で次回に回る分の余裕（送信時間帯で数える）
const CONFIRM_CHECKS = 2; // 何回連続で観測したら通知するか
const READ_FAIL_CONFIRM_CHECKS = 4; // シートを読めない状態がこの回数続いたら（約1時間）通知
const REMIND_HOURS = 3; // 未解消のまま再通知する間隔
const MAX_LIST = 5; // 1種類あたりメッセージに列挙する件数

// SMS電話ログの列（0始まり。GAS 側 COL と対応）
const C = { ID: 0, ENDED: 2, BUSINESS: 3, S1: 7, S2: 12, NOTE: 17 };

export type Kind = "read" | "stale" | "status" | "overdue" | "error" | "sending";

export interface Problem {
  key: string; // 通知・解消を追跡する単位（行の問題は Call Id ごと）
  kind: Kind;
  id?: string; // Call Id
  text: string;
}

export interface Snapshot {
  problems: Problem[];
  rowState: Map<string, string>; // Call Id -> 現在の1回目状態（解消理由の表示用）
  skipped: Set<Kind>; // 今回は判定していない種類（時間帯外・読み取り失敗）。継続中の扱いを据え置く
}

const streaks = new Map<string, number>();
const notified = new Map<string, Problem>();
const resolvedLog: string[] = []; // 通知済みのうち解消した項目（全解消の通知で使う）
let lastNotifyAt = 0;

// ---- 時刻: すべて「JSTの壁時計をUTCとして表したms」で扱う（シリアル値がそのまま対応する） ----
const DAY_MS = 86_400_000;
const HOUR_MS = 3_600_000;
const SERIAL_EPOCH = 25569; // 1970-01-01 のシリアル値

function nowJms(): number {
  return Date.now() + 9 * HOUR_MS;
}
function serialToJms(v: RawCell | undefined): number | null {
  return typeof v === "number" && v > SERIAL_EPOCH ? (v - SERIAL_EPOCH) * DAY_MS : null;
}
function fmtJms(jms: number): string {
  const d = new Date(jms);
  const hm = `${d.getUTCHours()}:${String(d.getUTCMinutes()).padStart(2, "0")}`;
  const today = new Date(nowJms());
  return d.getUTCDate() === today.getUTCDate() && d.getUTCMonth() === today.getUTCMonth()
    ? hm
    : `${d.getUTCMonth() + 1}/${d.getUTCDate()} ${hm}`;
}

export interface SmsConfig {
  mode: string;
  sendHourStart: number;
  sendHourEnd: number;
  firstDelayMorningH: number;
  firstDelayAfternoonH: number;
  firstNightSendHour: number;
  firstMaxHours: number;
  secondMaxHours: number;
  allBusinesses: boolean;
  businesses: Set<string>;
}

export function parseConfig(rows: RawCell[][], bizRows: RawCell[][]): SmsConfig {
  const kv = new Map<string, string>();
  for (const r of rows) if (r[0]) kv.set(String(r[0]).trim(), String(r[1] ?? "").trim());
  const num = (k: string, d: number) => Number(kv.get(k) || d);
  const biz = bizRows.map((r) => String(r[0] ?? "").trim()).filter(Boolean);
  // 既定値は GAS の loadConfig_ と同じにする
  return {
    mode: (kv.get("MODE") || "DRY_RUN").toUpperCase(),
    sendHourStart: num("SEND_HOUR_START", 8),
    sendHourEnd: num("SEND_HOUR_END", 20),
    firstDelayMorningH: num("FIRST_DELAY_MORNING_H", 6),
    firstDelayAfternoonH: num("FIRST_DELAY_AFTERNOON_H", 3),
    firstNightSendHour: num("FIRST_NIGHT_SEND_HOUR", 10),
    firstMaxHours: num("FIRST_MAX_HOURS", 24),
    secondMaxHours: num("SECOND_MAX_HOURS", 96),
    allBusinesses: biz.includes("*"),
    businesses: new Set(biz),
  };
}

/** GAS の firstSendAt_ と同じ規則で1回目の予定送信時刻を求める */
function firstSendAt(endJms: number, cfg: SmsConfig): number {
  const h = new Date(endJms).getUTCHours();
  if (h >= 6 && h < 12) return endJms + cfg.firstDelayMorningH * HOUR_MS;
  if (h >= 12 && h < 18) return endJms + cfg.firstDelayAfternoonH * HOUR_MS;
  const day = Math.floor(endJms / DAY_MS) * DAY_MS + (h >= 18 ? DAY_MS : 0);
  return day + cfg.firstNightSendHour * HOUR_MS;
}

/** from〜to のうち送信時間帯（start〜end時）に入っている分数 */
function sendWindowMinutes(from: number, to: number, cfg: SmsConfig): number {
  let total = 0;
  for (let day = Math.floor(from / DAY_MS) * DAY_MS; day < to; day += DAY_MS) {
    const s = Math.max(from, day + cfg.sendHourStart * HOUR_MS);
    const e = Math.min(to, day + cfg.sendHourEnd * HOUR_MS);
    if (e > s) total += (e - s) / 60_000;
  }
  return total;
}

async function takeSnapshot(): Promise<Snapshot> {
  const [cfgRows, monitor, bizRows, idCol] = await readRangesRaw(MGMT_SS_ID, [
    CONFIG_RANGE,
    MONITOR_RANGE,
    BUSINESS_RANGE,
    `${LOG_SHEET}!A2:A`,
  ]);
  const lastRow = idCol.length + 1;
  const firstRow = Math.max(2, lastRow - LOG_TAIL_ROWS + 1);
  const [logRows] = await readRangesRaw(MGMT_SS_ID, [`${LOG_SHEET}!A${firstRow}:R${lastRow}`]);
  return evaluateReviewSms(parseConfig(cfgRows, bizRows), monitor, logRows, nowJms());
}

/** 判定本体（シート読み取りと切り離した純関数。now は JST 壁時計の ms。過去時点の検証にも使う） */
export function evaluateReviewSms(
  cfg: SmsConfig,
  monitor: RawCell[][],
  logRows: RawCell[][],
  now: number,
): Snapshot {
  const problems: Problem[] = [];
  const rowState = new Map<string, string>();
  const skipped = new Set<Kind>();

  // 最終実行の鮮度（送信時間帯に入って STALE_MINUTES 経ってから、終了直後まで）
  const lastRun = serialToJms(monitor[0]?.[1]);
  const result = String(monitor[1]?.[1] ?? "").trim();
  const nowMin = new Date(now).getUTCHours() * 60 + new Date(now).getUTCMinutes();
  const inStaleWindow =
    nowMin >= cfg.sendHourStart * 60 + STALE_MINUTES && nowMin <= cfg.sendHourEnd * 60 + 15;
  if (!inStaleWindow) skipped.add("stale");
  else if (lastRun === null || now - lastRun > STALE_MINUTES * 60_000) {
    problems.push({
      key: "stale",
      kind: "stale",
      text:
        lastRun === null
          ? "最終実行の時刻が読めません（SMS設定 H1 が空か日時以外）。"
          : `最終実行が ${fmtJms(lastRun)} から更新されていません（${Math.round((now - lastRun) / 60_000)}分経過。GAS は10分ごとに実行される設定）。`,
    });
  }

  // 結果欄
  if (result && !result.startsWith("OK")) {
    problems.push({ key: `status:${result.split(":")[0]}`, kind: "status", text: `結果欄: \`${result.slice(0, 200)}\`` });
  }

  // 行ごとの状態
  for (const r of logRows) {
    const id = String(r[C.ID] ?? "").trim();
    const end = serialToJms(r[C.ENDED]);
    if (!id || end === null) continue;
    const s1 = String(r[C.S1] ?? "").trim();
    const s2 = String(r[C.S2] ?? "").trim();
    rowState.set(id, s1);
    const business = String(r[C.BUSINESS] ?? "").trim();
    const label = `${id} ${business}`;
    const sinceEnd = now - end;

    if ((s1 === "SENDING" || s2 === "SENDING") && sinceEnd <= cfg.secondMaxHours * HOUR_MS) {
      problems.push({ key: `sending:${id}`, kind: "sending", id, text: `${label}（切電 ${fmtJms(end)}）` });
      continue;
    }
    if (sinceEnd > cfg.firstMaxHours * HOUR_MS) continue; // 1回目の送信窓の外
    if (!cfg.allBusinesses && !cfg.businesses.has(business)) continue;

    if (s1 === "ERROR") {
      const note = String(r[C.NOTE] ?? "").trim();
      problems.push({ key: `error:${id}`, kind: "error", id, text: `${label}${note ? `：${note.slice(0, 80)}` : ""}` });
    } else if (s1 === "" && cfg.mode !== "DRY_RUN") {
      const due = firstSendAt(end, cfg);
      if (due < now && sendWindowMinutes(due, now, cfg) >= OVERDUE_GRACE_MINUTES) {
        problems.push({ key: `overdue:${id}`, kind: "overdue", id, text: `${label}（予定 ${fmtJms(due)}）` });
      }
    }
  }

  return { problems, rowState, skipped };
}

const KIND_ORDER: Kind[] = ["read", "stale", "status", "overdue", "error", "sending"];
const KIND_HEAD: Record<Kind, string> = {
  read: "監視側がシートを読めていません",
  stale: "定期実行が止まっている可能性",
  status: "直近の実行が正常終了していません",
  overdue: `送信予定を${OVERDUE_GRACE_MINUTES}分以上過ぎても未送信`,
  error: "送信エラー（送信窓内で再試行中）",
  sending: "送信結果不明（SENDINGのまま・自動再送なし）",
};

function describe(problems: Problem[], fresh: Set<string>): string[] {
  const lines: string[] = [];
  for (const kind of KIND_ORDER) {
    const items = problems.filter((p) => p.kind === kind);
    if (items.length === 0) continue;
    const mark = items.some((p) => fresh.has(p.key)) ? "" : "（継続）";
    if (kind === "read" || kind === "stale" || kind === "status") {
      lines.push(`• *${KIND_HEAD[kind]}*${mark}：${items.map((p) => p.text).join(" / ")}`);
    } else {
      lines.push(`• *${KIND_HEAD[kind]}：${items.length}件*${mark}`);
      items.slice(0, MAX_LIST).forEach((p) => lines.push(`    ${p.text}`));
      if (items.length > MAX_LIST) lines.push(`    ほか${items.length - MAX_LIST}件`);
    }
  }
  return lines;
}

function hints(problems: Problem[]): string[] {
  const kinds = new Set(problems.map((p) => p.kind));
  const all = problems.map((p) => p.text).join(" ");
  const out: string[] = [];
  if (/401/.test(all)) {
    out.push("401（認証エラー）は自動で再試行しません（連続10回でIPブロックの仕様）。先にメディア4uの管理画面でアカウント状態（未入金による停止など）を確認してください。");
  }
  if (kinds.has("stale")) out.push("Apps Script の「トリガー」に main（10分ごと）が残っているか、「実行数」で失敗が続いていないかを確認してください。");
  if (kinds.has("sending")) out.push("SENDING の行は、メディア4uの送信履歴で送信済みなら SENT、未送信なら空欄に戻すと次回以降に扱われます。");
  if (kinds.has("overdue")) out.push("1回目は切電から24時間を過ぎると送られません（未送信のまま確定します）。");
  return out;
}

async function dm(text: string): Promise<void> {
  const opened = await app.client.conversations.open({ users: SLACK_USER_ID });
  const channel = opened.channel?.id;
  if (!channel) throw new Error("DM channel を開けませんでした");
  await app.client.chat.postMessage({ channel, text, mrkdwn: true, unfurl_links: false });
}

function resolutionOf(p: Problem, snap: Snapshot): string {
  if (!p.id) return "";
  const s = snap.rowState.get(p.id);
  if (s === "SENT" || s === "DUP") return "→ 送信済み";
  if (s === undefined) return "→ 監視範囲外";
  if (s === "" || s === "ERROR") return "→ 送信期限（24時間）切れで未送信のまま";
  return `→ ${s}`;
}

/** 1回分の監視。snapshot / send / clock は検証時に差し替える */
export async function runReviewSmsCheck(
  snapshot: () => Promise<Snapshot> = takeSnapshot,
  send: (text: string) => Promise<void> = dm,
  clock: () => number = Date.now,
): Promise<void> {
  let snap: Snapshot;
  try {
    snap = await snapshot();
  } catch (e) {
    console.error("[ReviewSmsWatch] snapshot failed:", e);
    snap = {
      problems: [{ key: "read", kind: "read", text: String((e as Error)?.message ?? e).slice(0, 160) }],
      rowState: new Map(),
      skipped: new Set(KIND_ORDER.filter((k) => k !== "read")),
    };
  }

  // 連続観測回数の更新（判定しなかった種類は据え置く）
  const present = new Set(snap.problems.map((p) => p.key));
  const settled = (key: string) => !present.has(key) && !snap.skipped.has(key.split(":")[0] as Kind);
  for (const key of [...streaks.keys()]) if (settled(key)) streaks.delete(key);
  for (const p of snap.problems) streaks.set(p.key, (streaks.get(p.key) ?? 0) + 1);

  const confirmed = snap.problems.filter(
    (p) => (streaks.get(p.key) ?? 0) >= (p.kind === "read" ? READ_FAIL_CONFIRM_CHECKS : CONFIRM_CHECKS),
  );

  // 解消: 通知済みの項目が、判定したうえで観測されなくなった。
  // 一部だけ先に解消した分も溜めておき、すべて解消した時点でまとめて知らせる
  for (const p of [...notified.values()]) {
    if (!settled(p.key)) continue;
    notified.delete(p.key);
    resolvedLog.push(`• ${KIND_HEAD[p.kind]}：${p.id ? `${p.text} ${resolutionOf(p, snap)}` : "解消"}`);
  }
  if (resolvedLog.length > 0 && notified.size === 0 && confirmed.length === 0) {
    const lines = resolvedLog.slice(0, 12);
    if (resolvedLog.length > 12) lines.push(`• ほか${resolvedLog.length - 12}件`);
    await send([":white_check_mark: *口コミSMS（review-sms）の異常が解消しました*", "", ...lines].join("\n"));
    console.log(`[ReviewSmsWatch] Resolved ${resolvedLog.length} problem(s).`);
    resolvedLog.length = 0;
  }

  if (confirmed.length === 0) return;
  const fresh = new Set(confirmed.filter((p) => !notified.has(p.key)).map((p) => p.key));
  const remindDue = clock() - lastNotifyAt >= REMIND_HOURS * HOUR_MS;
  if (fresh.size === 0 && !remindDue) return;

  const message = [
    fresh.size > 0
      ? ":rotating_light: *口コミSMS（review-sms）の送信が止まっている可能性があります*"
      : `:rotating_light: *口コミSMS（review-sms）の異常が続いています*（${REMIND_HOURS}時間ごとの再通知）`,
    "",
    ...describe(confirmed, fresh),
    "",
    ...hints(confirmed),
    `確認先: <${SHEET_URL}|RF-TC-エンドユーザー管理（SMS設定・SMS電話ログ）> / <${SCRIPT_URL}|Apps Script>`,
  ].join("\n");
  await send(message);
  confirmed.forEach((p) => notified.set(p.key, p));
  lastNotifyAt = clock();
  console.log(`[ReviewSmsWatch] Alerted: ${confirmed.map((p) => p.key).join(", ")}`);
}

/** テスト用: 1回分の判定結果を返す（通知・状態更新はしない） */
export async function inspectReviewSms(): Promise<Problem[]> {
  return (await takeSnapshot()).problems;
}

export function scheduleReviewSmsWatch(): void {
  // GAS の送信時間帯（既定 8〜20時台）＋終了直後まで。夜間に鳴らさない
  cron.schedule(
    "*/15 8-21 * * *",
    async () => {
      try {
        await runReviewSmsCheck();
      } catch (e) {
        console.error("[ReviewSmsWatch] check failed:", e);
      }
    },
    { timezone: "Asia/Tokyo" },
  );
  console.log("[Scheduler] Review SMS watch scheduled: every 15 min 8:00-21:45 JST");
}
