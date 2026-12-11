/**
 * 훅 진입점 end-to-end. 스크립트를 프로세스로 띄워 stdin → stdout 계약과 **exit 0 불변식**을
 * 고정한다. 세션 기록은 임시 디렉터리에 만든다.
 *
 * 실행자의 환경에 `KOREAN_GUARD_OFF` 가 있으면 결과가 갈리므로 물려받은 환경에서 지운다.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DISABLE_ENV_VAR } from "../lib/korean-reply.ts";

const HOOK = join(import.meta.dir, "korean-reply.ts");

const ENGLISH =
  "The build failed because the cache path changed. Fix the path and run it again to make it pass.";
const KOREAN =
  "빌드가 실패한 까닭은 캐시 경로가 바뀌었기 때문입니다. 경로를 고치고 다시 실행하면 통과합니다.";

let workspace: string;

beforeAll(() => {
  workspace = mkdtempSync(join(tmpdir(), "korean-reply-"));
});

afterAll(() => {
  rmSync(workspace, { recursive: true, force: true });
});

type HookResult = { code: number | null; stdout: string; stderr: string };

function runHook(
  stdin: string,
  extraEnv: Record<string, string> = {},
): HookResult {
  const env: Record<string, string | undefined> = { ...process.env };
  delete env[DISABLE_ENV_VAR];
  const proc = Bun.spawnSync([process.execPath, "run", HOOK], {
    cwd: workspace,
    env: { ...env, ...extraEnv },
    stdin: new TextEncoder().encode(stdin),
    stdout: "pipe",
    stderr: "pipe",
  });
  return {
    code: proc.exitCode,
    stdout: proc.stdout.toString().trim(),
    stderr: proc.stderr.toString().trim(),
  };
}

function stopEvent(fields: Record<string, unknown>): string {
  return JSON.stringify({
    session_id: "session-1",
    hook_event_name: "Stop",
    stop_hook_active: false,
    ...fields,
  });
}

function writeTranscript(name: string, entries: unknown[]): string {
  const path = join(workspace, name);
  writeFileSync(
    path,
    `${entries.map((entry) => JSON.stringify(entry)).join("\n")}\n`,
  );
  return path;
}

const user = (content: unknown) => ({
  type: "user",
  message: { role: "user", content },
});
const assistant = (text: string) => ({
  type: "assistant",
  message: { role: "assistant", content: [{ type: "text", text }] },
});

function expectPass(result: HookResult): void {
  expect(result.code).toBe(0);
  expect(result.stdout).toBe("");
}

function expectBlock(result: HookResult): { decision: string; reason: string } {
  expect(result.code).toBe(0);
  const output = JSON.parse(result.stdout) as {
    decision: string;
    reason: string;
  };
  expect(output.decision).toBe("block");
  return output;
}

describe("korean-reply 진입점", () => {
  test("한국어 답은 통과다", () => {
    expectPass(runHook(stopEvent({ last_assistant_message: KOREAN })));
  });

  test("60자 넘는 영어 답은 막는다", () => {
    const output = expectBlock(
      runHook(stopEvent({ last_assistant_message: ENGLISH })),
    );

    expect(output).toEqual({
      decision: "block",
      reason:
        "직전 답이 한국어가 아니었습니다(한글 비율 0%). 같은 내용을 한국어로 다시 써서 답하세요. 코드·경로·명령·식별자는 원래대로 둡니다. 도구는 다시 부르지 않습니다.",
    });
  });

  test("짧은 영어 답은 통과다", () => {
    expectPass(
      runHook(stopEvent({ last_assistant_message: "Done. Tests pass." })),
    );
  });

  test("stop_hook_active 면 영어 답도 통과다 — 한 번만 막는다", () => {
    expectPass(
      runHook(
        stopEvent({ last_assistant_message: ENGLISH, stop_hook_active: true }),
      ),
    );
  });

  test(`${DISABLE_ENV_VAR}=1 이면 아무것도 하지 않는다`, () => {
    expectPass(
      runHook(stopEvent({ last_assistant_message: ENGLISH }), {
        [DISABLE_ENV_VAR]: "1",
      }),
    );
  });

  test("코드 블록과 경로가 많아도 본문이 한국어면 통과다", () => {
    const reply = [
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

    expectPass(runHook(stopEvent({ last_assistant_message: reply })));
  });

  test("last_assistant_message 가 없으면 세션 기록의 마지막 답으로 판정한다", () => {
    const english = writeTranscript("english.jsonl", [
      user("빌드 왜 깨졌어?"),
      assistant(ENGLISH),
    ]);
    const korean = writeTranscript("korean.jsonl", [
      user("빌드 왜 깨졌어?"),
      assistant(KOREAN),
    ]);

    expectBlock(runHook(stopEvent({ transcript_path: english })));
    expectPass(runHook(stopEvent({ transcript_path: korean })));
  });

  test("세션 기록에서 tool_result 만 있는 사용자 항목은 턴 경계가 아니다", () => {
    // 경계로 보면 영어 답 하나만 남아 막힌다. 경계가 아니면 앞의 한국어 글과 합쳐 통과다.
    const path = writeTranscript("tool-result.jsonl", [
      user("빌드 왜 깨졌어?"),
      assistant(`${KOREAN} ${KOREAN}`),
      user([{ type: "tool_result", tool_use_id: "toolu_1", content: "ok" }]),
      assistant(ENGLISH),
    ]);

    expectPass(runHook(stopEvent({ transcript_path: path })));
  });

  test("사용자 글은 턴 경계다 — 그 앞 턴의 한국어 답은 세지 않는다", () => {
    const path = writeTranscript("user-boundary.jsonl", [
      user("첫 질문"),
      assistant(`${KOREAN} ${KOREAN}`),
      user("두 번째 질문"),
      assistant(ENGLISH),
    ]);

    expectBlock(runHook(stopEvent({ transcript_path: path })));
  });

  test("세션 기록이 없으면 통과다", () => {
    expectPass(
      runHook(stopEvent({ transcript_path: join(workspace, "absent.jsonl") })),
    );
  });

  test("깨진 stdin 은 출력 없이 exit 0", () => {
    for (const stdin of ["{not json", "", "[1, 2]", "null"]) {
      const result = runHook(stdin);
      expectPass(result);
      expect(result.stderr).toBe("");
    }
  });
});
