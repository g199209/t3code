// oxlint-disable effecttsgo/node-builtin-import -- The Desktop LAN listener uses Node HTTP and streams the APK from disk.
import * as NodeFS from "node:fs";
import * as NodeHttp from "node:http";
import * as NodeStream from "node:stream";

import {
  ANDROID_APK_MIME_TYPE,
  ANDROID_UPDATE_APK_NAME,
  ANDROID_UPDATE_MANIFEST_NAME,
  ANDROID_UPDATE_MANIFEST_PATH,
  ANDROID_UPDATE_RESOURCE_DIRECTORY,
  AndroidUpdateRelease,
  androidUpdateApkPath,
} from "@t3tools/shared/androidUpdate";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

export interface PublishedAndroidUpdate {
  readonly release: AndroidUpdateRelease;
  readonly apkPath: string;
}

class AndroidUpdatePublicationError extends Schema.TaggedError<AndroidUpdatePublicationError>()(
  "AndroidUpdatePublicationError",
  { cause: Schema.Defect() },
) {}

const JsonRelease = Schema.fromJsonString(AndroidUpdateRelease);
const decodeRelease = Schema.decodeUnknownEffect(JsonRelease);
const encodeRelease = Schema.encodeEffect(JsonRelease);

export const readBundledRelease = Effect.fn("desktop.androidUpdate.readBundledRelease")(function* (
  resourcesPath: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const directory = path.join(resourcesPath, ANDROID_UPDATE_RESOURCE_DIRECTORY);
  const manifestPath = path.join(directory, ANDROID_UPDATE_MANIFEST_NAME);
  if (!(yield* fs.exists(manifestPath))) return null;
  const release = yield* fs.readFileString(manifestPath).pipe(Effect.flatMap(decodeRelease));
  const apkPath = path.join(directory, ANDROID_UPDATE_APK_NAME);
  const apk = yield* fs.stat(apkPath);
  if (apk.type !== "File" || apk.size !== BigInt(release.size)) {
    return yield* new AndroidUpdatePublicationError({
      cause: "The bundled Android APK does not match its release file.",
    });
  }
  return { release, apkPath } satisfies PublishedAndroidUpdate;
});

export const listen = Effect.fn("desktop.androidUpdate.listen")(function* (input: {
  readonly host: string;
  readonly port: number;
  readonly publication: PublishedAndroidUpdate;
}) {
  const { release, apkPath } = input.publication;
  const manifest = yield* encodeRelease(release);
  const apkUrl = androidUpdateApkPath(release);

  return yield* Effect.callback<
    { readonly url: string; readonly close: () => void },
    AndroidUpdatePublicationError
  >((resume, signal) => {
    const server = NodeHttp.createServer((request, response) => {
      if (request.method !== "GET" && request.method !== "HEAD") {
        response.writeHead(405, { allow: "GET, HEAD" }).end();
        return;
      }
      response.setHeader("Cache-Control", "no-store");
      if (request.url === ANDROID_UPDATE_MANIFEST_PATH) {
        response.writeHead(200, { "Content-Type": "application/json" }).end(manifest);
      } else if (request.url === apkUrl) {
        const rangeHeader = request.headers.range;
        let start = 0;
        let end = release.size - 1;
        let partial = false;
        if (typeof rangeHeader === "string" && rangeHeader.trim().length > 0) {
          const match = /^bytes=(\d+)-(\d*)$/.exec(rangeHeader.trim());
          if (match === null) {
            response.writeHead(416, { "Content-Range": `bytes */${release.size}` }).end();
            return;
          }
          start = Number(match[1]);
          end = match[2] === "" ? release.size - 1 : Math.min(Number(match[2]), release.size - 1);
          if (
            !Number.isSafeInteger(start) ||
            !Number.isSafeInteger(end) ||
            start < 0 ||
            start >= release.size ||
            end < start
          ) {
            response.writeHead(416, { "Content-Range": `bytes */${release.size}` }).end();
            return;
          }
          partial = true;
        }
        const headers: NodeHttp.OutgoingHttpHeaders = {
          "Accept-Ranges": "bytes",
          "Content-Type": ANDROID_APK_MIME_TYPE,
          "Content-Length": end - start + 1,
          ...(partial ? { "Content-Range": `bytes ${start}-${end}/${release.size}` } : {}),
        };
        const statusCode = partial ? 206 : 200;
        if (request.method === "HEAD") {
          response.writeHead(statusCode, headers).end();
          return;
        }
        const file = NodeFS.createReadStream(apkPath, partial ? { start, end } : undefined);
        file.once("open", () => {
          response.writeHead(statusCode, headers);
          NodeStream.pipeline(file, response, (error) => {
            if (error) response.destroy(error);
          });
        });
        file.once("error", () => {
          if (!response.headersSent) response.writeHead(503).end();
        });
        response.once("close", () => file.destroy());
      } else {
        response.writeHead(404).end();
      }
    });
    const close = () => {
      server.close();
      server.closeAllConnections();
    };
    server.on("error", (cause) =>
      resume(Effect.fail(new AndroidUpdatePublicationError({ cause }))),
    );
    server.listen({ host: input.host, port: input.port, signal }, () => {
      const address = server.address();
      if (address && typeof address !== "string") {
        resume(Effect.succeed({ url: `http://${input.host}:${address.port}`, close }));
      }
    });
    return Effect.sync(close);
  });
});
