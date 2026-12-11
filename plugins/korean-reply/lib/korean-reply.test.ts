import { describe, expect, it } from "bun:test";
import {
  blockDecision,
  judgeReply,
  KOREAN_RATIO_THRESHOLD,
  MIN_LETTERS,
  replyFromTranscript,
  stripNonProse,
} from "./korean-reply.ts";

const ENGLISH =
  "The build failed because the cache path changed. Fix the path and run it again to make it pass.";
const KOREAN =
  "빌드가 실패한 까닭은 캐시 경로가 바뀌었기 때문입니다. 경로를 고치고 다시 실행하면 통과합니다.";

const CODE_HEAVY_REPLY = [
  "`src/build/cache-key.ts` 의 키 계산 순서를 바꿨습니다.",
  "```ts",
  "export function computeCacheKey(input: BuildInput): CacheKey {",
  "  const workspaceConfig = readWorkspaceConfig(input.workspaceRoot);",
  "  const lockfileHash = hashLockfile(workspaceConfig.lockfilePath);",
  "  if (!input.targets.includes('release')) return { kind: 'none' };",
  "  return combineHashes(input.targets, lockfileHash) ?? fallbackKey(lockfileHash);",
  "}",
  "```",
  "`bun run check` 가 통과하고 ~/dev/repo/docs/runbook.md 도 같이 고쳤습니다.",
  "자세한 내용은 https://github.com/example/repo/pull/12 를 보세요.",
  KOREAN,
].join("\n");

function jsonl(entries: unknown[]): string {
  return entries
    .map((entry) => (typeof entry === "string" ? entry : JSON.stringify(entry)))
    .join("\n");
}

const user = (content: unknown) => ({
  type: "user",
  message: { role: "user", content },
});
const assistant = (text: string) => ({
  type: "assistant",
  message: {
    role: "assistant",
    content: [
      { type: "text", text },
      { type: "tool_use", id: "toolu_1", name: "Bash", input: {} },
    ],
  },
});
const toolResult = user([
  { type: "tool_result", tool_use_id: "toolu_1", content: "ok" },
]);

describe("stripNonProse", () => {
  it("코드 펜스·인라인 코드·URL·링크 대상을 지운다", () => {
    const text = [
      "앞 ```ts\nconst answer = 42;\n``` 뒤",
      "`bun run check` 실행",
      "https://github.com/example/repo/pull/1 참고",
      "[문서](https://example.com/docs) 링크",
    ].join("\n");

    const prose = stripNonProse(text);

    expect(prose).not.toMatch(/const|answer|bun|github|example|docs/);
    expect(prose).toContain("문서");
  });

  it("경로 모양과 확장자가 붙은 파일 이름을 지운다", () => {
    const prose = stripNonProse(
      "~/dev/app 과 ./src/main 과 ../lib/util 과 /usr/bin/env, config.json 과 notes.md",
    );

    expect(prose).not.toMatch(/dev|app|src|main|lib|util|usr|env|config|notes/);
  });

  it("슬래시 뒤의 한글도 경로 모양으로 본다", () => {
    expect(stripNonProse("조회/기록/설정")).not.toContain("기록");
  });

  it("한글이 붙은 파일 이름은 낱말 경계가 아니라 지우지 않는다", () => {
    expect(stripNonProse("설정은config.json에")).toContain("config");
  });
});

describe("judgeReply", () => {
  it("한국어 답은 통과다", () => {
    expect(judgeReply(KOREAN).kind).toBe("pass");
  });

  it("긴 영어 답은 막고 한글 비율을 정수 퍼센트로 준다", () => {
    expect(judgeReply(ENGLISH)).toMatchObject({ kind: "block", percent: 0 });
  });

  it(`글자가 ${MIN_LETTERS}자보다 적으면 판정하지 않는다`, () => {
    expect(judgeReply("a".repeat(MIN_LETTERS - 1)).kind).toBe("pass");
    expect(judgeReply("a".repeat(MIN_LETTERS)).kind).toBe("block");
  });

  it(`한글 비율이 정확히 ${KOREAN_RATIO_THRESHOLD} 이면 통과다`, () => {
    expect(judgeReply(`${"가".repeat(12)}${"a".repeat(48)}`).kind).toBe("pass");
    expect(judgeReply(`${"가".repeat(11)}${"a".repeat(49)}`)).toMatchObject({
      kind: "block",
      percent: 18,
    });
  });

  it("코드와 경로가 많아도 본문이 한국어면 통과다", () => {
    // 지우지 않고 세면 한글 비율이 기준보다 낮다 — 지우는 것이 판정을 가른다.
    const raw = {
      hangul: CODE_HEAVY_REPLY.match(/[가-힣]/g)?.length ?? 0,
      latin: CODE_HEAVY_REPLY.match(/[A-Za-z]/g)?.length ?? 0,
    };
    expect(raw.hangul / (raw.hangul + raw.latin)).toBeLessThan(
      KOREAN_RATIO_THRESHOLD,
    );

    const verdict = judgeReply(CODE_HEAVY_REPLY);

    expect(verdict.kind).toBe("pass");
    expect(verdict.hangul + verdict.latin).toBeGreaterThanOrEqual(MIN_LETTERS);
  });

  it("빈 글은 통과다", () => {
    expect(judgeReply("").kind).toBe("pass");
  });
});

describe("blockDecision", () => {
  it("Stop 훅의 block 출력 모양이다", () => {
    expect(blockDecision(7)).toEqual({
      decision: "block",
      reason:
        "직전 답이 한국어가 아니었습니다(한글 비율 7%). 같은 내용을 한국어로 다시 써서 답하세요. 코드·경로·명령·식별자는 원래대로 둡니다. 도구는 다시 부르지 않습니다.",
    });
  });
});

describe("replyFromTranscript", () => {
  it("마지막 사용자 글 뒤의 어시스턴트 글만 이어 붙인다", () => {
    const tail = jsonl([
      user("첫 질문"),
      assistant("앞 턴의 답"),
      user("두 번째 질문"),
      assistant("하나"),
      assistant("둘"),
    ]);

    expect(replyFromTranscript(tail, false)).toBe("하나\n둘");
  });

  it("tool_result 만 있는 사용자 항목은 턴 경계가 아니다", () => {
    const tail = jsonl([
      user("질문"),
      assistant("도구 앞"),
      toolResult,
      assistant("도구 뒤"),
    ]);

    expect(replyFromTranscript(tail, false)).toBe("도구 앞\n도구 뒤");
  });

  it("공백뿐인 text 블록만 있는 사용자 항목도 턴 경계가 아니다", () => {
    const tail = jsonl([
      user("질문"),
      assistant("앞"),
      user([{ type: "text", text: "   " }]),
      assistant("뒤"),
    ]);

    expect(replyFromTranscript(tail, false)).toBe("앞\n뒤");
  });

  it("깨진 JSON 줄과 객체가 아닌 줄은 건너뛴다", () => {
    const tail = jsonl([
      user("질문"),
      "{broken",
      "42",
      "null",
      assistant("답"),
    ]);

    expect(replyFromTranscript(tail, false)).toBe("답");
  });

  it("잘라 읽은 끝부분이면 첫 줄을 버린다", () => {
    const tail = jsonl([assistant("잘린 줄"), user("질문"), assistant("답")]);
    const onlyAssistant = jsonl([assistant("잘린 줄"), assistant("답")]);

    expect(replyFromTranscript(tail, true)).toBe("답");
    expect(replyFromTranscript(onlyAssistant, true)).toBe("답");
    expect(replyFromTranscript(onlyAssistant, false)).toBe("잘린 줄\n답");
  });

  it("CRLF 줄바꿈도 읽는다", () => {
    const tail = [user("질문"), assistant("답")]
      .map((entry) => JSON.stringify(entry))
      .join("\r\n");

    expect(replyFromTranscript(tail, false)).toBe("답");
  });

  it("사용자 글이 없으면 끝부분의 어시스턴트 글 전부다", () => {
    expect(
      replyFromTranscript(jsonl([assistant("가"), assistant("나")]), false),
    ).toBe("가\n나");
  });
});
