import { describe, expect, it } from "@effect/vitest";
import { DEFAULT_SERVER_SETTINGS } from "@t3tools/contracts/settings";
import * as TestSourceControlHost from "@t3tools/source-control-testing/TestSourceControlHost";
import * as SourceControlHost from "@t3tools/source-control-core/server/SourceControlHost";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as SourceControlRateLimit from "@t3tools/source-control-core/server/SourceControlRateLimit";
import * as FileSystem from "effect/FileSystem";
import * as FeatureFlags from "@t3tools/shared/FeatureFlags";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as PlatformError from "effect/PlatformError";
import { VcsProcessSpawnError, VcsProcessExitError } from "@t3tools/contracts/vcs";
import * as Layer from "effect/Layer";
import * as IssueTrackerHost from "@t3tools/source-control-core/server/IssueTrackerHost";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientError from "effect/http/HttpClientError";
import type * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import * as CodeupApi from "./CodeupApi.ts";
import * as ProjexIssueTracker from "./ProjexIssueTracker.ts";
import { driver } from "./driver.ts";

const repository = (path = "org-a/team/repo") => ({
  id: 123,
  pathWithNamespace: path,
  defaultBranch: "develop",
  webUrl: `https://codeup.aliyun.com/${path}`,
  httpUrlToRepo: `https://codeup.aliyun.com/${path}.git`,
  sshUrlToRepo: `git@codeup.aliyun.com:${path}.git`,
});
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });

function harness(
  respond: (request: HttpClientRequest.HttpClientRequest) => Response = () => json(repository()),
  organizationTokens: Record<string, string> = { "org-a": "token-a", "org-b": "token-b" },
) {
  const sent: Array<{ url: string; token: string | undefined; redirect: string | undefined }> = [];
  const signals: AbortSignal[] = [];
  const http = HttpClient.make((request, _url, _signal, fiber) => {
    signals.push(_signal);
    sent.push({
      url: request.url,
      token: request.headers["x-yunxiao-token"],
      redirect: Context.getOrUndefined(fiber.context, FetchHttpClient.RequestInit)?.redirect,
    });
    return Effect.succeed(HttpClientResponse.fromWeb(request, respond(request)));
  });
  const layer = CodeupApi.layer.pipe(
    Layer.provideMerge(Layer.succeed(HttpClient.HttpClient, http)),
    Layer.provideMerge(
      TestSourceControlHost.layer({
        process: {
          run: () =>
            Effect.fail(
              new VcsProcessExitError({
                command: "aliyun-devops",
                exitCode: 1,
                detail: "not configured",
                cwd: "/tmp",
                operation: "CodeupApi.request",
              }),
            ),
        },
        settings: {
          ...DEFAULT_SERVER_SETTINGS,
          sourceControlHosts: {
            codeup: { organizationTokens },
          },
        },
      }),
    ),
  );
  return {
    layer: layer.pipe(
      Layer.provideMerge(FileSystem.layerNoop({})),
      Layer.provideMerge(SourceControlRateLimit.layer),
      Layer.provideMerge(NodeCrypto.layer),
      Layer.provideMerge(FeatureFlags.layerTest()),
      Layer.provide(Layer.succeed(HostProcess.Environment, {})),
    ),
    sent,
    signals,
  };
}

describe("Codeup API and driver", () => {
  it.effect.each(["separate", "existing"] as const)(
    "reads a bound ProjeX work item and verifies its project with a %s login",
    (source) => {
      const root = "https://openapi-rdc.aliyuncs.com/oapi/v1";
      const workitem = {
        id: "internal-id",
        serialNumber: "TEAM-12",
        subject: "Example task",
        categoryId: "Task",
        space: { id: "space-a", name: "项目名称" },
        creator: { id: "author", name: "Author" },
        assignedTo: { id: "assignee", name: "李四" },
        status: { name: "Done", displayName: "已完成" },
        statusStageId: "4",
        gmtCreate: 1000,
        gmtModified: 2000,
        updateStatusAt: 2000,
        description: "Details",
      };
      const path = `${root}/projex/organizations/org-a`;
      const responses = new Map<string, unknown>([
        [`${root}/platform/user`, { id: "author", name: "Author" }],
        [`${root}/platform/organizations`, [{ id: "org-a", name: "Organization" }]],
        [`${path}/projects:search`, [{ id: "space-a", name: "Project" }]],
        [`${path}/workitems:search`, [workitem]],
        [`${path}/workitems/TEAM-12`, workitem],
        [
          `${path}/workitems/internal-id/comments`,
          [{ id: "comment-1", user: { id: "author" }, content: "A comment", gmtCreate: 2000 }],
        ],
      ]);
      const { layer, sent } = harness(
        (request) =>
          request.url === `${root}/platform/user` &&
          request.headers["x-yunxiao-token"] === "token-b"
            ? json(null, 401)
            : responses.has(request.url)
              ? json(responses.get(request.url))
              : json(null, 404),
        { "org-b": "token-b", "org-a": "token-a" },
      );
      return Effect.gen(function* () {
        const issueTracker = yield* ProjexIssueTracker.make;
        const login = yield* source === "existing"
          ? issueTracker.probeEnvironmentLogin
          : issueTracker.probeCredential({ token: "projex-token", fields: {} });
        expect(login).toEqual({
          account: "Author",
          scopes: [{ key: "org-a/space-a", name: "Organization / Project" }],
        });
        const target = { cwd: "/tmp", host: "devops.aliyun.com", scope: "org-a/space-a" };
        const page = yield* issueTracker.listIssues({
          ...target,
          involvement: "all",
          state: "closed",
          assignee: "assignee",
          sort: "updated",
          limit: 10,
        });
        expect(page).toMatchObject({
          items: [
            {
              key: "TEAM-12",
              scopeName: "项目名称",
              assignees: [{ login: "assignee", name: "李四" }],
              state: { category: "closed", closeReason: "completed" },
            },
          ],
          nextCursor: null,
        });
        const detail = yield* issueTracker.getIssue({ ...target, key: "TEAM-12" });
        expect(detail).toMatchObject({
          url: "https://devops.aliyun.com/projex/task/TEAM-12",
          scopeName: "项目名称",
          body: "Details",
          comments: [{ body: "A comment" }],
          viewerPermissions: { comment: false, setState: false },
        });
        expect(issueTracker.parseIssueUrl(new URL(detail.url))).toEqual({
          host: target.host,
          key: "TEAM-12",
          scope: null,
        });
        const error = yield* issueTracker
          .getIssue({ ...target, scope: "org-a/space-b", key: "TEAM-12" })
          .pipe(Effect.flip);
        expect(error.reason).toBe("not-found");
        expect(sent.filter((request) => request.url.endsWith("/comments"))).toHaveLength(1);
        if (source === "existing") {
          expect(
            sent.filter((request) => request.url.startsWith(path)).map((request) => request.token),
          ).toEqual(Array<string>(5).fill("token-a"));
          expect(yield* issueTracker.getViewer()).toBe("author");
        } else {
          const codeup = yield* CodeupApi.CodeupApi;
          yield* codeup.request({ operation: "ListOrganizations", organizationId: "org-a" });
          expect(sent.map((request) => request.token)).toEqual([
            ...Array<string>(7).fill("projex-token"),
            "token-a",
          ]);
        }
      }).pipe(
        Effect.provideService(IssueTrackerHost.IssueTrackerHost, {
          credentials: {
            get: () =>
              Effect.succeedSome(
                source === "existing" ? null : { token: "projex-token", fields: {} },
              ),
          },
        }),
        Effect.provide(layer),
      );
    },
  );

  it.effect("resolves organization token references through the host before calling Codeup", () => {
    const settings = {
      ...DEFAULT_SERVER_SETTINGS,
      sourceControlHosts: {
        codeup: {
          organizationTokens: {
            "org-a": { provider: "personal", reference: "op://Private/Codeup/token" },
          },
        },
      },
    };
    const http = HttpClient.make((request) => {
      expect(request.headers["x-yunxiao-token"]).toBe("resolved-token");
      return Effect.succeed(HttpClientResponse.fromWeb(request, json(repository())));
    });
    return Effect.gen(function* () {
      const api = yield* CodeupApi.CodeupApi;
      expect((yield* api.getRepository("org-a/team/repo")).id).toBe(123);
    }).pipe(
      Effect.provide(
        CodeupApi.layer.pipe(
          Layer.provide(
            Layer.effect(
              SourceControlHost.SourceControlHost,
              Effect.gen(function* () {
                const host = yield* SourceControlHost.SourceControlHost;
                return {
                  ...host,
                  settings: {
                    ...host.settings,
                    getWithSecrets: (kind: string) => {
                      expect(kind).toBe("codeup");
                      return Effect.succeed({
                        ...settings,
                        sourceControlHosts: {
                          codeup: { organizationTokens: { "org-a": "resolved-token" } },
                        },
                      });
                    },
                  },
                };
              }),
            ).pipe(Layer.provide(TestSourceControlHost.layer({ settings }))),
          ),
          Layer.provide(Layer.succeed(HttpClient.HttpClient, http)),
          Layer.provide(Layer.succeed(HostProcess.Environment, {})),
          Layer.provide(Layer.succeed(HostProcess.WorkingDirectory, "/server")),
        ),
      ),
    );
  });

  it.effect("routes only to the fixed API host with the matching organization's token", () => {
    const { layer, sent } = harness((request) =>
      json(repository(request.url.includes("/org-b/") ? "org-b/team/repo" : undefined)),
    );
    return Effect.gen(function* () {
      const api = yield* CodeupApi.CodeupApi;
      yield* api.getRepository("git@codeup.aliyun.com:org-a/team/repo.git");
      yield* api.getRepository("org-b/team/repo");
      expect(sent).toEqual([
        {
          url: "https://openapi-rdc.aliyuncs.com/oapi/v1/codeup/organizations/org-a/repositories/org-a%2Fteam%2Frepo",
          token: "token-a",
          redirect: "manual",
        },
        {
          url: "https://openapi-rdc.aliyuncs.com/oapi/v1/codeup/organizations/org-b/repositories/org-b%2Fteam%2Frepo",
          token: "token-b",
          redirect: "manual",
        },
      ]);
      const missing = yield* api.getRepository("org-c/team/repo").pipe(Effect.flip);
      expect(missing.reason).toBe("not-configured");
      expect(
        (yield* api.getRepository("https://evil.test/org-a/repo").pipe(Effect.flip)).reason,
      ).toBe("invalid-repository");
      expect(sent).toHaveLength(2);
    }).pipe(Effect.provide(layer));
  });

  it.effect("applies replacement, removal, and reconnection without a stale credential", () => {
    const { layer, sent } = harness();
    return Effect.gen(function* () {
      const api = yield* CodeupApi.CodeupApi;
      const settings = yield* TestSourceControlHost.TestSourceControlHostSettings;
      yield* api.getRepository("org-a/team/repo");
      yield* settings.update({
        sourceControlHosts: { codeup: { organizationTokens: { "org-a": "replacement" } } },
      });
      yield* api.getRepository("org-a/team/repo");
      yield* settings.update({ sourceControlHosts: { codeup: { organizationTokens: {} } } });
      expect((yield* api.getRepository("org-a/team/repo").pipe(Effect.flip)).reason).toBe(
        "not-configured",
      );
      expect((yield* api.probe)[0]?.error?.reason).toBe("not-configured");
      yield* settings.update({
        sourceControlHosts: { codeup: { organizationTokens: { "org-a": "reconnected" } } },
      });
      yield* api.getRepository("org-a/team/repo");
      expect(sent.map((request) => request.token)).toEqual([
        "token-a",
        "replacement",
        "reconnected",
      ]);
    }).pipe(Effect.provide(layer));
  });

  it.effect.each([
    [401, "unauthenticated"],
    [403, "forbidden"],
    [404, "not-found"],
    [429, "rate-limited"],
    [503, "unavailable"],
    [302, "unavailable"],
  ] as const)("reports HTTP %s without leaking or retrying its body", ([status, reason]) => {
    const { layer, sent, signals } = harness(() =>
      json({ message: "private-error-body token-a" }, status),
    );
    return Effect.gen(function* () {
      const error = yield* (yield* CodeupApi.CodeupApi)
        .getRepository("org-a/team/repo")
        .pipe(Effect.flip);
      expect(error.reason).toBe(reason);
      expect(error.status).toBe(status);
      expect(JSON.stringify(error)).not.toContain("private-error-body");
      expect(sent).toHaveLength(1);
      expect(signals[0]?.aborted).toBe(true);
    }).pipe(Effect.provide(layer));
  });

  it.effect("rejects responses belonging to another repository and foreign clone URLs", () => {
    const { layer } = harness(() =>
      json({ ...repository(), sshUrlToRepo: "git@evil.test:org-a/team/repo.git" }),
    );
    return Effect.gen(function* () {
      const api = yield* CodeupApi.CodeupApi;
      expect((yield* api.getRepository("org-a/team/repo").pipe(Effect.flip)).reason).toBe(
        "invalid-response",
      );
      expect((yield* api.getRepository("org-b/team/repo").pipe(Effect.flip)).reason).toBe(
        "invalid-response",
      );
    }).pipe(Effect.provide(layer));
  });

  it.effect("bounds repository payloads", () => {
    const { layer } = harness(() => new Response("x".repeat(2 * 1024 * 1024 + 1)));
    return Effect.gen(function* () {
      const error = yield* (yield* CodeupApi.CodeupApi)
        .getRepository("org-a/team/repo")
        .pipe(Effect.flip);
      expect(error.reason).toBe("invalid-response");
    }).pipe(Effect.provide(layer));
  });

  it.effect(
    "rejects malformed JSON and allows an empty repository's missing default branch",
    () => {
      let malformed = true;
      const { layer } = harness(() =>
        malformed ? new Response("{") : json({ ...repository(), defaultBranch: "" }),
      );
      return Effect.gen(function* () {
        const api = yield* CodeupApi.CodeupApi;
        expect((yield* api.getRepository("org-a/team/repo").pipe(Effect.flip)).reason).toBe(
          "invalid-response",
        );
        malformed = false;
        const instance = yield* driver.make;
        expect(
          yield* instance.sourceControl.getDefaultBranch({
            cwd: "/repo",
            context: {
              provider: { kind: driver.kind, name: "Codeup", baseUrl: "https://codeup.aliyun.com" },
              remoteName: "origin",
              remoteUrl: "git@codeup.aliyun.com:org-a/team/repo.git",
            },
          }),
        ).toBeNull();
      }).pipe(Effect.scoped, Effect.provide(layer));
    },
  );

  it.effect("keeps a transport error's credential out of serialized failures", () => {
    const http = HttpClient.make((request) =>
      Effect.fail(
        new HttpClientError.HttpClientError({
          reason: new HttpClientError.TransportError({ request, cause: "offline" }),
        }),
      ),
    );
    const layer = CodeupApi.layer.pipe(
      Layer.provideMerge(Layer.succeed(HttpClient.HttpClient, http)),
      Layer.provide(
        TestSourceControlHost.layer({
          settings: {
            ...DEFAULT_SERVER_SETTINGS,
            sourceControlHosts: {
              codeup: { organizationTokens: { "org-a": "private-pat-value" } },
            },
          },
        }),
      ),
    );
    return Effect.gen(function* () {
      const error = yield* (yield* CodeupApi.CodeupApi)
        .getRepository("org-a/team/repo")
        .pipe(Effect.flip);
      expect(error.reason).toBe("unavailable");
      expect(JSON.stringify(error)).not.toContain("private-pat-value");
    }).pipe(Effect.provide(layer));
  });

  it.effect(
    "exposes the verified clone URLs and default branch through the registered driver",
    () => {
      const { layer, sent } = harness();
      return Effect.gen(function* () {
        const instance = yield* driver.make;
        expect(
          yield* instance.sourceControl.getRepositoryCloneUrls({
            cwd: "/repo",
            repository: "org-a/team/repo",
          }),
        ).toEqual({
          nameWithOwner: "org-a/team/repo",
          url: "https://codeup.aliyun.com/org-a/team/repo.git",
          sshUrl: "git@codeup.aliyun.com:org-a/team/repo.git",
        });
        expect(
          yield* instance.sourceControl.getDefaultBranch({
            cwd: "/repo",
            context: {
              provider: { kind: driver.kind, name: "Codeup", baseUrl: "https://codeup.aliyun.com" },
              remoteName: "upstream",
              remoteUrl: "git@codeup.aliyun.com:org-a/team/repo.git",
            },
          }),
        ).toBe("develop");
        expect(instance.pullRequests?.capabilities.diff).toBe(true);
        expect(
          (yield* instance.sourceControl
            .createRepository({ cwd: "/repo", repository: "org-a/new", visibility: "public" })
            .pipe(Effect.flip)).detail,
        ).toContain("private repository");
        expect(sent).toHaveLength(2);
      }).pipe(Effect.scoped, Effect.provide(layer));
    },
  );

  it.effect("probes each organization independently and preserves partial failures", () => {
    const { layer } = harness((request) =>
      request.url.includes("/org-a/") ? json([{ id: 123 }]) : json({}, 403),
    );
    return Effect.gen(function* () {
      const instance = yield* driver.make;
      if (instance.discovery.type !== "api") throw new Error("Expected API discovery");
      const auth = yield* instance.discovery.probeAuth;
      expect(auth.status).toBe("authenticated");
      expect(auth.detail).toMatchObject({
        value: expect.stringContaining("1 of 2 organizations connected"),
      });
      expect(auth.detail).toMatchObject({ value: expect.stringContaining("org-b:") });
    }).pipe(Effect.scoped, Effect.provide(layer));
  });
});

describe("Codeup automatic authentication", () => {
  const automatic = (
    environment: NodeJS.ProcessEnv,
    missingWrapper = false,
    failedWrapper = false,
    output?: ReturnType<typeof TestSourceControlHost.processOutput>,
  ) => {
    const calls: Array<{ command: string; args: ReadonlyArray<string>; env?: NodeJS.ProcessEnv }> =
      [];
    const sent: Array<string | undefined> = [];
    const http = HttpClient.make((request) => {
      sent.push(request.headers["x-yunxiao-token"]);
      return Effect.succeed(HttpClientResponse.fromWeb(request, json(repository())));
    });
    const layer = CodeupApi.layer.pipe(
      Layer.provideMerge(Layer.succeed(HttpClient.HttpClient, http)),
      Layer.provide(
        TestSourceControlHost.layer({
          process: {
            run: (input) => {
              calls.push(input);
              if (input.command === "aliyun-devops" && missingWrapper)
                return Effect.fail(
                  new VcsProcessSpawnError({
                    operation: input.operation,
                    command: input.command,
                    cwd: input.cwd,
                    cause: PlatformError.systemError({
                      _tag: "NotFound",
                      module: "ChildProcess",
                      method: "spawn",
                    }),
                  }),
                );
              if (failedWrapper)
                return Effect.fail(
                  new VcsProcessExitError({
                    operation: input.operation,
                    command: input.command,
                    cwd: input.cwd,
                    exitCode: 1,
                    detail: "private stderr",
                  }),
                );
              return Effect.succeed(
                output ?? TestSourceControlHost.processOutput(JSON.stringify(repository())),
              );
            },
          },
        }),
      ),
      Layer.provide(Layer.succeed(HostProcess.Environment, environment)),
    );
    return { layer, calls, sent };
  };
  it.effect.each([false, true])(
    "uses a credential wrapper, with CLI fallback only when missing: %s",
    (missing) => {
      const { layer, calls, sent } = automatic({}, missing);
      return Effect.gen(function* () {
        yield* (yield* CodeupApi.CodeupApi).getRepository("org-a/team/repo");
        expect(calls.map((c) => c.command)).toEqual(
          missing ? ["aliyun-devops", "aliyun"] : ["aliyun-devops"],
        );
        expect(calls.at(-1)?.args).toContain("org-a%2Fteam%2Frepo");
        expect(calls.at(-1)?.env).toEqual({
          ALIBABA_CLOUD_YUNXIAO_API_BASE_URL: "openapi-rdc.aliyuncs.com",
        });
        expect(sent).toHaveLength(0);
      }).pipe(Effect.provide(layer));
    },
  );
  it.effect("does not retry a failing credential wrapper with another account", () => {
    const { layer, calls } = automatic({}, false, true);
    return Effect.gen(function* () {
      const error = yield* (yield* CodeupApi.CodeupApi)
        .getRepository("org-a/team/repo")
        .pipe(Effect.flip);
      expect(calls).toHaveLength(1);
      expect(JSON.stringify(error)).not.toContain("private stderr");
    }).pipe(Effect.provide(layer));
  });
  it.effect.each([
    [401, "unauthenticated"],
    [403, "forbidden"],
    [404, "not-found"],
    [429, "rate-limited"],
    [503, "unavailable"],
  ] as const)("preserves CLI SDK HTTP %s without exposing stderr", ([status, reason]) => {
    const { layer, calls } = automatic(
      {},
      false,
      false,
      TestSourceControlHost.processOutput("", {
        exitCode: ChildProcessSpawner.ExitCode(1),
        stderr: `Error: request execution failed: SDKError:\n   StatusCode: ${status}\n   Data: private-error-body`,
      }),
    );
    return Effect.gen(function* () {
      const error = yield* (yield* CodeupApi.CodeupApi)
        .getRepository("org-a/team/repo")
        .pipe(Effect.flip);
      expect(error.reason).toBe(reason);
      expect(error.status).toBe(status);
      expect(JSON.stringify(error)).not.toContain("private-error-body");
      expect(calls).toHaveLength(1);
      expect(calls[0]).toMatchObject({ allowNonZeroExit: true });
    }).pipe(Effect.provide(layer));
  });
  it.effect.each(["unstructured", "truncated", "invalid-utf8"] as const)(
    "does not infer absence from incomplete CLI errors: %s",
    (scenario) => {
      const { layer } = automatic({}, false, false, {
        ...TestSourceControlHost.processOutput("", {
          exitCode: ChildProcessSpawner.ExitCode(1),
          stderr:
            scenario === "unstructured"
              ? "Local configuration error 404"
              : "SDKError:\n   StatusCode: 404\n",
        }),
        stderrTruncated: scenario === "truncated",
        stderrInvalidUtf8: scenario === "invalid-utf8",
      });
      return Effect.gen(function* () {
        const error = yield* (yield* CodeupApi.CodeupApi)
          .getRepository("org-a/team/repo")
          .pipe(Effect.flip);
        expect(error.reason).toBe("unavailable");
        expect(error.status).toBeNull();
      }).pipe(Effect.provide(layer));
    },
  );
  it.effect("uses the environment PAT only for its configured organization", () => {
    const { layer, calls, sent } = automatic({
      ALIBABA_CLOUD_YUNXIAO_ACCESS_TOKEN: "env-pat",
      ALIBABA_CLOUD_YUNXIAO_ORGANIZATION_ID: "org-a",
    });
    return Effect.gen(function* () {
      const api = yield* CodeupApi.CodeupApi;
      yield* api.getRepository("org-a/team/repo");
      expect(
        (yield* api
          .request({
            operation: "GetRepository",
            organizationId: "org-b",
            params: { repositoryId: "org-b/repo" },
          })
          .pipe(Effect.asVoid, Effect.flip)).reason,
      ).toBe("not-configured");
      expect(sent).toEqual(["env-pat"]);
      expect(calls).toHaveLength(0);
    }).pipe(Effect.provide(layer));
  });
  it.effect("does not redirect credentials from another deployment into Central Edition", () => {
    const { layer, calls, sent } = automatic({
      ALIBABA_CLOUD_YUNXIAO_ACCESS_TOKEN: "other-pat",
      ALIBABA_CLOUD_YUNXIAO_ORGANIZATION_ID: "org-a",
      ALIBABA_CLOUD_YUNXIAO_API_BASE_URL: "https://private.example",
    });
    return Effect.gen(function* () {
      expect(
        (yield* (yield* CodeupApi.CodeupApi).getRepository("org-a/team/repo").pipe(Effect.flip))
          .reason,
      ).toBe("not-configured");
      expect(sent).toHaveLength(0);
      expect(calls).toHaveLength(0);
    }).pipe(Effect.provide(layer));
  });
});
