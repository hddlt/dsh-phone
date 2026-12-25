/**
 * dsh-phone — DSH tools for controlling an Android phone over adb.
 *
 * Design notes:
 * - adb comes from `config.adbPath` or `DSH_PHONE_ADB`, and falls back to `adb`
 *   on PATH.
 * - When no device is attached, the tool runs `adb connect` once for each
 *   target in `config.devices` (e.g. a Tailscale or LAN `host:port`).
 * - Screenshots land in the session working directory; the tool returns the
 *   absolute path so a follow-up `read_image` can view them.
 * - Every adb call has a timeout and a maxBuffer so it can never hang the host.
 *
 * @module dsh-phone
 */

import { execFile } from "node:child_process";
import { appendFileSync, mkdirSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join } from "node:path";

export const name = "dsh-phone";

export const inject = ["tools", "workingDirectory"];

/** Wireless adb targets (`host:port`) tried when no device is attached. */
const DEFAULT_DEVICES = [];

/** keyevent 名 → Android 键码。 */
const KEYCODES = {
  home: 3,
  back: 4,
  recent: 187,
  power: 26,
  wake: 224,
  sleep: 223,
  enter: 66,
  delete: 67,
  volume_up: 24,
  volume_down: 25,
};

function resolveAdb(configured) {
  // Explicit config wins, then the environment, then an `adb` on PATH.
  if (typeof configured === "string" && configured.trim()) return configured.trim();
  const env = process.env.DSH_PHONE_ADB;
  if (typeof env === "string" && env.trim()) return env.trim();
  return "adb";
}

/** 跑一次 adb，返回 { stdout, stderr }；非零退出抛错并带上 stderr。 */
function adb(adbPath, args, options = {}) {
  const { timeout = 30000, buffer = false } = options;
  return new Promise((resolve, reject) => {
    execFile(
      adbPath,
      args,
      {
        timeout,
        maxBuffer: 96 * 1024 * 1024,
        encoding: buffer ? "buffer" : "utf8",
        windowsHide: true,
      },
      (error, stdout, stderr) => {
        if (error) {
          const detail = buffer ? "" : String(stderr ?? "").trim();
          const message = detail || error.message;
          reject(new Error(`adb ${args.join(" ")} 失败：${message}`));
          return;
        }
        resolve({ stdout, stderr });
      },
    );
  });
}

/** 解析 `adb devices -l` 的在线设备。 */
async function listDevices(adbPath) {
  const { stdout } = await adb(adbPath, ["devices", "-l"], { timeout: 15000 });
  return String(stdout)
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line && !line.startsWith("List of devices"))
    .map((line) => {
      const [serial, state, ...rest] = line.split(/\s+/);
      const meta = rest.join(" ");
      const model = /model:(\S+)/.exec(meta)?.[1];
      return { serial, state, model, raw: line };
    })
    .filter((entry) => entry.state === "device");
}

/** 确保有设备可用：没有就按配置地址连一次。 */
async function ensureDevice(adbPath, config, requested) {
  if (requested) return requested;
  const existing = await listDevices(adbPath);
  if (existing.length > 0) return existing[0].serial;
  const targets = Array.isArray(config.devices) && config.devices.length > 0
    ? config.devices
    : DEFAULT_DEVICES;
  for (const target of targets) {
    try {
      await adb(adbPath, ["connect", target], { timeout: 8000 });
    } catch {
      /* 连不上就试下一个 */
    }
    const after = await listDevices(adbPath);
    if (after.length > 0) return after[0].serial;
  }
  throw new Error(
    "没有可用的手机：未检测到已连接的 adb 设备，且按 config.devices 里的地址也连不上。"
      + "请确认手机已开启无线调试 / adb TCP（例如 host:port），并在插件配置的 devices 里填上该地址。"
      + "无线 adb 在手机重启后可能失效，需要重新开启一次（插 USB 执行 adb tcpip 5555，或使用系统无线调试）。",
  );
}

/** 从 PNG 头部读尺寸。 */
function pngSize(buffer) {
  if (!buffer || buffer.length < 24) return null;
  if (buffer.readUInt32BE(0) !== 0x89504e47) return null;
  return { width: buffer.readUInt32BE(16), height: buffer.readUInt32BE(20) };
}

/** 取本次会话的工作目录，取不到就用配置里的目录。 */
function workingDirectoryService(ctx) {
  try {
    return ctx.workingDirectory;
  } catch {
    return undefined;
  }
}

function resolveOutDir(ctx, config, exec) {
  if (config.screenshotDir) return config.screenshotDir;
  try {
    const service = workingDirectoryService(ctx);
    const session = exec?.agent?.session;
    if (service && session) {
      const cwd = service.get(session);
      if (cwd) return join(cwd, ".phone");
    }
  } catch {
    /* 落到兜底 */
  }
  return join(process.cwd(), ".phone");
}

function stamp() {
  const d = new Date();
  const pad = (n) => String(n).padStart(2, "0");
  return `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`;
}

const textOut = (_args, value) => [{ type: "text", text: String(value.text ?? JSON.stringify(value)) }];

const STRICT_OBJECT = { type: "object", additionalProperties: true, required: ["text"], properties: { text: { type: "string" } } };

export function apply(ctx, config = {}) {
  const adbPath = resolveAdb(config.adbPath);
  // 加载留痕：宿主重启后靠这行确认插件真的进来了。
  try {
    const dshHome = process.env.DSH_HOME || join(homedir(), ".dsh");
    const logDir = join(dshHome, "logs");
    mkdirSync(logDir, { recursive: true });
    appendFileSync(join(logDir, "phone-plugin.log"), `${new Date().toISOString()} loaded adb=${adbPath}\n`, "utf8");
  } catch {
    /* 日志失败不影响插件 */
  }
  const register = (definition) => {
    try {
      ctx.tools.register(definition);
    } catch (error) {
      ctx.logger?.warn?.(`dsh-phone: 注册 ${definition.name} 失败：${error?.message ?? error}`);
    }
  };

  register({
    name: "phone_status",
    description:
      "Show the connected Android phone: adb serial, model, Android version, battery, and the app in the foreground. "
      + "Reconnects once through Tailscale when no device is attached.",
    parameters: { type: "object", additionalProperties: false, properties: {} },
    output: { schema: STRICT_OBJECT, render: textOut },
    async execute(_args, exec) {
      const serial = await ensureDevice(adbPath, config, undefined);
      const run = (cmd) => adb(adbPath, ["-s", serial, "shell", cmd], { timeout: 20000 })
        .then((r) => String(r.stdout).trim())
        .catch(() => "");
      const [model, release, brand, battery, focus, all] = await Promise.all([
        run("getprop ro.product.model"),
        run("getprop ro.build.version.release"),
        run("getprop ro.product.brand"),
        run("dumpsys battery | grep -E 'level|status'"),
        run("dumpsys window | grep mCurrentFocus"),
        listDevices(adbPath),
      ]);
      const level = /level:\s*(\d+)/.exec(battery)?.[1];
      const app = /mCurrentFocus=Window\{\S+ \S+ ([^\s}]+)/.exec(focus)?.[1];
      const lines = [
        `设备: ${serial}`,
        `机型: ${brand || "?"} ${model || "?"} · Android ${release || "?"}`,
        `电量: ${level ?? "?"}%`,
        `前台: ${app ?? "?"}`,
        `在线设备数: ${all.length}`,
      ];
      return { text: lines.join("\n"), serial, model, brand, release: release, battery: level ?? null, app: app ?? null };
    },
  });

  register({
    name: "phone_screenshot",
    description:
      "Capture the phone screen to a PNG file on this machine and return its absolute path. "
      + "Follow up with read_image on that path to see the screen.",
    parameters: {
      type: "object",
      additionalProperties: false,
      properties: {
        savePath: { type: "string", description: "Absolute path for the PNG. Defaults to <workspace>/.phone/shot-<timestamp>.png" },
        device: { type: "string", description: "adb serial to target; defaults to the only attached device." },
      },
    },
    output: { schema: STRICT_OBJECT, render: textOut },
    async execute(args, exec) {
      const serial = await ensureDevice(adbPath, config, args.device);
      const { stdout } = await adb(adbPath, ["-s", serial, "exec-out", "screencap", "-p"], {
        timeout: 40000,
        buffer: true,
      });
      const file = args.savePath && isAbsolute(args.savePath)
        ? args.savePath
        : join(resolveOutDir(ctx, config, exec), `shot-${stamp()}.png`);
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(file, stdout);
      const size = pngSize(stdout);
      const bytes = stdout.length;
      const dims = size ? `${size.width}x${size.height}` : "?";
      return {
        text: `截图: ${file}\n尺寸: ${dims}  大小: ${(bytes / 1024).toFixed(1)} KB\n设备: ${serial}`,
        path: file,
        bytes,
        width: size?.width ?? null,
        height: size?.height ?? null,
        serial,
      };
    },
  });

  register({
    name: "phone_tap",
    description:
      "Tap, long-press or swipe on the phone screen. Give the starting point in device pixels; "
      + "add toX/toY to swipe from that point instead of tapping.",
    parameters: {
      type: "object",
      additionalProperties: false,
      required: ["x", "y"],
      properties: {
        x: { type: "number", description: "Start x in device pixels (screenshot width)." },
        y: { type: "number", description: "Start y in device pixels (screenshot height)." },
        durationMs: { type: "number", description: "Press duration; above ~400 means long-press." },
        toX: { type: "number", description: "End x for a swipe." },
        toY: { type: "number", description: "End y for a swipe." },
        device: { type: "string", description: "adb serial; defaults to the only attached device." },
      },
    },
    output: { schema: STRICT_OBJECT, render: textOut },
    async execute(args, exec) {
      const serial = await ensureDevice(adbPath, config, args.device);
      const x = Math.round(Number(args.x));
      const y = Math.round(Number(args.y));
      const duration = args.durationMs === undefined ? undefined : Math.round(Number(args.durationMs));
      let cmd;
      let what;
      if (args.toX !== undefined && args.toY !== undefined) {
        const toX = Math.round(Number(args.toX));
        const toY = Math.round(Number(args.toY));
        cmd = `input swipe ${x} ${y} ${toX} ${toY} ${duration ?? 300}`;
        what = `滑动 (${x},${y}) → (${toX},${toY}) ${duration ?? 300}ms`;
      } else if (duration !== undefined) {
        cmd = `input swipe ${x} ${y} ${x} ${y} ${duration}`;
        what = `长按 (${x},${y}) ${duration}ms`;
      } else {
        cmd = `input tap ${x} ${y}`;
        what = `点击 (${x},${y})`;
      }
      await adb(adbPath, ["-s", serial, "shell", cmd], { timeout: 20000 });
      return { text: `已执行: ${what}`, action: what };
    },
  });

  register({
    name: "phone_input",
    description:
      "Send text or a system key to the phone. Text goes through `adb shell input text`, which only handles ASCII — "
      + "for Chinese switch the phone's own keyboard instead. Keys: home, back, recent, power, wake, sleep, enter, delete, volume_up, volume_down.",
    parameters: {
      type: "object",
      additionalProperties: false,
      properties: {
        text: { type: "string", description: "ASCII text to type into the focused field." },
        key: {
          type: "string",
          enum: ["home", "back", "recent", "power", "wake", "sleep", "enter", "delete", "volume_up", "volume_down"],
          description: "A single system key event.",
        },
        device: { type: "string", description: "adb serial; defaults to the only attached device." },
      },
    },
    output: { schema: STRICT_OBJECT, render: textOut },
    async execute(args, exec) {
      // Validate arguments before touching the device, so bad input fails fast
      // and never needs a connected phone.
      if (typeof args.text === "string" && args.text.length > 0 && /[^\x20-\x7E]/.test(args.text)) {
        throw new Error("input text 只支持 ASCII：中文/符号请用手机键盘，或用 phone_shell 调输入法。");
      }
      if (typeof args.key === "string" && args.key.length > 0 && KEYCODES[args.key] === undefined) {
        throw new Error(`未知按键：${args.key}`);
      }
      if ((typeof args.text !== "string" || args.text.length === 0)
        && (typeof args.key !== "string" || args.key.length === 0)) {
        throw new Error("需要 text 或 key 之一。");
      }
      const serial = await ensureDevice(adbPath, config, args.device);
      const done = [];
      if (typeof args.text === "string" && args.text.length > 0) {
        const escaped = args.text.replace(/([\\&|;<>()$"'`*\s])/g, "\\$1");
        await adb(adbPath, ["-s", serial, "shell", `input text ${escaped}`], { timeout: 20000 });
        done.push(`输入 "${args.text}"`);
      }
      if (typeof args.key === "string" && args.key.length > 0) {
        const code = KEYCODES[args.key];
        await adb(adbPath, ["-s", serial, "shell", `input keyevent ${code}`], { timeout: 20000 });
        done.push(`按键 ${args.key}`);
      }
      return { text: `已执行: ${done.join("、")}`, action: done.join("、") };
    },
  });

  register({
    name: "phone_shell",
    description:
      "Run one shell command on the phone through adb and return stdout/stderr. "
      + "The escape hatch for anything the other phone tools do not cover (pm, am, dumpsys, settings, uiautomator).",
    parameters: {
      type: "object",
      additionalProperties: false,
      required: ["command"],
      properties: {
        command: { type: "string", description: "Shell command to run on the device, e.g. 'pm list packages -3'." },
        timeoutMs: { type: "number", description: "Timeout in milliseconds; defaults to 30000." },
        device: { type: "string", description: "adb serial; defaults to the only attached device." },
      },
    },
    output: { schema: STRICT_OBJECT, render: textOut },
    async execute(args, exec) {
      const serial = await ensureDevice(adbPath, config, args.device);
      const timeout = Math.min(Math.max(Math.round(Number(args.timeoutMs) || 30000), 1000), 300000);
      const { stdout, stderr } = await adb(adbPath, ["-s", serial, "shell", args.command], { timeout });
      const out = String(stdout ?? "").trimEnd();
      const err = String(stderr ?? "").trimEnd();
      const body = [out && `stdout:\n${out}`, err && `stderr:\n${err}`].filter(Boolean).join("\n\n") || "(无输出)";
      return { text: body, stdout: out, stderr: err };
    },
  });
}
