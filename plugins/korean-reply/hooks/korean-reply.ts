#!/usr/bin/env bun
/**
 * Stop 훅 진입점. 턴이 끝날 때 stdin 으로 이벤트 JSON 을 받아, 마지막 답이 한국어가 아니면
 * `{"decision":"block","reason":…}` 를 stdout 에 쓴다. 그 밖에는 아무것도 쓰지 않는다.
 *
 * 판정은 `lib/korean-reply.ts` 에 있다. 이 파일은 환경변수·stdin·세션 기록 파일만 읽는다.
 *
 * ### Invariants
 *
 * - **어떤 경우에도 exit code 0.** 파싱·파일 읽기 어디서 던져도 판정 없이 끝난다(fail-open).
 *   예상하지 못한 예외만 stderr 에 한 줄 남긴다.
 * - **한 번만 막는다.** `stop_hook_active` 면 이 훅이 이미 한 번 되돌린 턴이라 통과시킨다.
 *   다시 쓴 답도 영어면 끝없이 되돌리게 된다.
 * - 판정할 글은 입력의 `last_assistant_message` 다. 훅이 돌 때 세션 기록에는 마지막 답이 아직
 *   적혀 있지 않을 수 있어서(그 앞의 중간 글로 판정하게 된다), 기록은 그 필드가 없을 때만 대신 읽는다.
 */
import { existsSync } from "node:fs";
import {
  blockDecision,
  DISABLE_ENV_VAR,
  judgeReply,
  replyFromTranscript,
  TRANSCRIPT_TAIL_BYTES,
} from "../lib/korean-reply.ts";

type HookEvent = Record<string, unknown>;

async function readEvent(): Promise<HookEvent | null> {
  try {
    const parsed: unknown = JSON.parse(await Bun.stdin.text());
    if (
      typeof parsed !== "object" ||
      parsed === null ||
      Array.isArray(parsed)
    ) {
      return null;
    }
    return parsed as HookEvent;
  } catch {
    return null;
  }
}

/** 세션 기록 끝부분에서 마지막 답을 꺼낸다. 기록이 없으면 빈 글이다. */
async function readTranscriptReply(path: unknown): Promise<string> {
  if (typeof path !== "string" || path.length === 0 || !existsSync(path)) {
    return "";
  }
  const file = Bun.file(path);
  const start = Math.max(0, file.size - TRANSCRIPT_TAIL_BYTES);
  const tail = await file.slice(start).text();
  return replyFromTranscript(tail, start > 0);
}

async function main(): Promise<string | null> {
  if (process.env[DISABLE_ENV_VAR] === "1") {
    return null;
  }
  const event = await readEvent();
  if (event === null || event.stop_hook_active) {
    return null;
  }
  const reply =
    typeof event.last_assistant_message === "string"
      ? event.last_assistant_message
      : await readTranscriptReply(event.transcript_path);
  const verdict = judgeReply(reply);
  return verdict.kind === "block"
    ? JSON.stringify(blockDecision(verdict.percent))
    : null;
}

try {
  const output = await main();
  if (output !== null) {
    console.log(output);
  }
} catch (error) {
  // fail-open. 사유만 한 줄로 남기고 판정을 만들지 않는다.
  console.error(`korean-reply: 판정을 건너뛴다 — ${String(error)}`);
}
