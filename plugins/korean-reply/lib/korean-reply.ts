/**
 * 마지막 답이 한국어인지 판정한다. `hooks/korean-reply.ts`(Stop 훅)의 판정 로직이다.
 *
 * 답에서 코드 펜스·인라인 코드·URL·마크다운 링크 대상·경로 모양을 지운 뒤 한글(`[가-힣]`)과
 * 라틴(`[A-Za-z]`) 글자 수를 센다. 둘을 합쳐 `MIN_LETTERS` 보다 적으면 판정하지 않고, 한글 비율이
 * `KOREAN_RATIO_THRESHOLD` 보다 낮을 때만 막는다.
 *
 * ### Invariants
 *
 * - **애매하면 통과다.** 짧은 답, 글 없는 턴, 읽을 수 없는 세션 기록은 막지 않는다. 가드 훅의
 *   deny-by-default 와 반대 방향인 까닭은 플러그인 `AGENTS.md` 에 있다.
 * - 부수효과가 없다. 환경변수·stdin·파일은 진입점이 읽어 넘긴다.
 */

/** 값이 정확히 `"1"` 이면 훅이 아무것도 하지 않는다. */
export const DISABLE_ENV_VAR = "KOREAN_GUARD_OFF";

/** 한글 / (한글 + 라틴) 이 이보다 낮으면 막는다. 같으면 통과다. */
export const KOREAN_RATIO_THRESHOLD = 0.2;

/** 지운 뒤 한글과 라틴 글자를 합쳐 이보다 적으면 판정하지 않는다. */
export const MIN_LETTERS = 60;

/** 세션 기록에서 읽는 끝부분의 크기. */
export const TRANSCRIPT_TAIL_BYTES = 4 * 1024 * 1024;

/**
 * 낱말 글자. 한글 같은 유니코드 글자도 낱말로 본다 — `/설정/경로` 도 경로 모양으로 지운다.
 * JS 의 `\w`·`\b` 는 ASCII 만 보므로 쓰지 않는다.
 */
const WORD = String.raw`[\p{L}\p{N}_]`;
/** 유니코드 낱말 경계(`\b`). 낱말 글자와 낱말 글자가 아닌 것 사이다. */
const BOUNDARY = `(?:(?<=${WORD})(?!${WORD})|(?<!${WORD})(?=${WORD}))`;
const FILE_EXTENSIONS = "ts|js|py|md|json|sh|tsx|yaml|yml";

/** 셀 글에서 지우는 것. 순서대로 지운다 — 코드 펜스 안의 URL 은 펜스와 함께 사라진다. */
const NON_PROSE: readonly RegExp[] = [
  // 코드 펜스
  /```[\s\S]*?```/g,
  // 인라인 코드
  /`[^`\n]*`/g,
  // URL
  /https?:\/\/\S+/gu,
  // 마크다운 링크 대상 `](...)`
  /\]\([^)]*\)/g,
  // 경로 모양: `/`·`./`·`../`·`~/` 로 시작하는 것, 확장자가 붙은 파일 이름
  new RegExp(
    String.raw`(?:~|\.{0,2})?/[\p{L}\p{N}_./@-]+|${BOUNDARY}[\p{L}\p{N}_-]+\.(?:${FILE_EXTENSIONS})${BOUNDARY}`,
    "gu",
  ),
];

const HANGUL = /[가-힣]/g;
const LATIN = /[A-Za-z]/g;

/** 코드·URL·링크 대상·경로 모양을 공백으로 바꾼다. */
export function stripNonProse(text: string): string {
  let rest = text;
  for (const pattern of NON_PROSE) {
    rest = rest.replace(pattern, " ");
  }
  return rest;
}

export type ReplyVerdict =
  | { kind: "pass"; hangul: number; latin: number }
  | { kind: "block"; hangul: number; latin: number; percent: number };

/** 답 하나를 판정한다. `percent` 는 한글 비율을 반올림한 정수 퍼센트다. */
export function judgeReply(text: string): ReplyVerdict {
  const prose = stripNonProse(text);
  const hangul = prose.match(HANGUL)?.length ?? 0;
  const latin = prose.match(LATIN)?.length ?? 0;
  const letters = hangul + latin;
  if (letters < MIN_LETTERS) {
    return { kind: "pass", hangul, latin };
  }
  const ratio = hangul / letters;
  if (ratio >= KOREAN_RATIO_THRESHOLD) {
    return { kind: "pass", hangul, latin };
  }
  return { kind: "block", hangul, latin, percent: Math.round(ratio * 100) };
}

/**
 * Stop 훅의 block 출력. `reason` 은 모델이 읽고 따르는 지시다 — 도구를 다시 부르지 말라는 문장을
 * 빼면 다시 쓰는 김에 도구까지 다시 부를 수 있다.
 */
export function blockDecision(percent: number): {
  decision: "block";
  reason: string;
} {
  return {
    decision: "block",
    reason:
      `직전 답이 한국어가 아니었습니다(한글 비율 ${percent}%). ` +
      "같은 내용을 한국어로 다시 써서 답하세요. " +
      "코드·경로·명령·식별자는 원래대로 둡니다. 도구는 다시 부르지 않습니다.",
  };
}

type JsonRecord = Record<string, unknown>;

function isRecord(value: unknown): value is JsonRecord {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function messageContent(entry: JsonRecord): unknown {
  return isRecord(entry.message) ? entry.message.content : undefined;
}

function isTextBlock(block: unknown): block is { type: "text"; text: string } {
  return (
    isRecord(block) && block.type === "text" && typeof block.text === "string"
  );
}

/** 사용자가 쓴 글이 있는 항목인가. `tool_result` 만 있는 항목은 턴 경계가 아니다. */
function hasUserText(entry: JsonRecord): boolean {
  const content = messageContent(entry);
  if (typeof content === "string") {
    return content.trim() !== "";
  }
  if (Array.isArray(content)) {
    return content.some(
      (block) => isTextBlock(block) && block.text.trim() !== "",
    );
  }
  return false;
}

function assistantText(entry: JsonRecord): string {
  const content = messageContent(entry);
  if (Array.isArray(content)) {
    return content
      .filter(isTextBlock)
      .map((block) => block.text)
      .join("\n");
  }
  return typeof content === "string" ? content : "";
}

function parseEntry(line: string): JsonRecord | null {
  try {
    const parsed: unknown = JSON.parse(line);
    return isRecord(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

/**
 * 세션 기록(JSONL) 끝부분에서 마지막 사용자 글 뒤의 어시스턴트 글을 이어 붙인다. 입력에
 * `last_assistant_message` 가 없을 때 그 대신 쓴다.
 *
 * - `truncated` 면 첫 줄은 중간에서 잘린 줄이라 버린다.
 * - JSON 객체로 읽히지 않는 줄은 건너뛴다.
 * - 도구 결과가 돌아올 때마다 기록에 사용자 항목이 생기므로, 글 없이 `tool_result` 만 있는 사용자
 *   항목은 턴 경계로 보지 않는다.
 */
export function replyFromTranscript(tail: string, truncated: boolean): string {
  const lines = tail.split(/\r?\n/);
  if (truncated) {
    lines.shift();
  }
  const entries: JsonRecord[] = [];
  for (const line of lines) {
    const entry = parseEntry(line);
    if (entry !== null) {
      entries.push(entry);
    }
  }

  const texts: string[] = [];
  for (const entry of entries.toReversed()) {
    if (entry.type === "user" && hasUserText(entry)) {
      break;
    }
    if (entry.type === "assistant") {
      texts.push(assistantText(entry));
    }
  }
  return texts.reverse().join("\n");
}
