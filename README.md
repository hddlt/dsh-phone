# dsh-phone

在 DSH 对话里通过 `adb` 控制一台 Android 手机：看状态、截图、点击/滑动、输入文本或系统按键、以及任意 adb shell 命令。

## 安装

```sh
dsh plugin add github:hddlt/dsh-phone
```

或本地开发时，在 profile 的 `package.json` 加 `"dsh-phone": "link:<仓库路径>"`，并把 `dsh-phone` 加进 `dsh.profile.bundles`。改完要重启 DSH 才生效。

## 配置

配置写在 profile 的 `cordis.patch.yml` 里，覆盖插件的 `config`：

```yaml
- patch:
    - id: phone
      config:
        adbPath: C:\Android\platform-tools\adb.exe   # 可选；不写则用环境变量 DSH_PHONE_ADB，再退回 PATH 上的 adb
        devices:                                     # 可选；没有已连接设备时依次 adb connect 这些地址
          - 192.168.1.50:5555
          - 100.64.0.10:5555                         # Tailscale 等虚拟网卡的地址也可以
```

`devices` 留空时只使用已经通过 USB 连接或已经 `adb connect` 上的设备。

## 工具

| 工具 | 参数 | 说明 |
| --- | --- | --- |
| `phone_status` | — | 设备序列号、机型、Android 版本、电量、前台应用；没有设备时按 `devices` 自动 `adb connect` |
| `phone_screenshot` | `savePath?` `device?` | 截图存成 PNG，返回绝对路径，接着可用 `read_image` 看图 |
| `phone_tap` | `x` `y` `durationMs?` `toX?` `toY?` | 点击 / 长按 / 滑动（给 `toX,toY` 即滑动） |
| `phone_input` | `text?` `key?` | ASCII 文本输入、系统按键（`home`/`back`/`recent`/`power`/`wake`/`sleep`/`enter`/`delete`/`volume_up`/`volume_down`） |
| `phone_shell` | `command` `timeoutMs?` | 任意 adb shell 命令；兜底用 |

每个工具还接受 `device` 参数（adb 序列号）；忽略时使用当前唯一/第一台在线设备。

截图默认落在会话工作区的 `.phone/shot-<时间戳>.png`；`savePath` 给绝对路径时写到那里。

## 前置条件

- 电脑上有可用的 `adb`（`adbPath`、`DSH_PHONE_ADB` 或 PATH），手机打开 USB 调试或无线调试并授权过这台电脑
- 走无线 adb 时：手机在 `host:port` 上监听 adb（Android 系统「无线调试」的配对方式，或插 USB 跑一次 `adb tcpip 5555`）；无线 adb 在手机重启后可能失效，需要重新开启
- 换设备 / 换 IP：改 `config.devices`

## 已知限制

- `phone_input` 的 `text` 只支持 ASCII；中文要么用手机自带键盘，要么装 ADBKeyboard 输入法后用 `phone_shell` 调
- `phone_screenshot` 依赖 `adb exec-out screencap -p`，个别定制 ROM 需要 root 或改用 `adb shell screencap` 再 pull

## 自检

宿主启动后看 `$DSH_HOME/logs/phone-plugin.log`（默认 `~/.dsh/logs/phone-plugin.log`），有一行 `loaded adb=...` 就说明插件已加载。

## 测试

```sh
npm test
```

离线测试只做工具注册/参数校验和“adb 不存在时的报错”，不会连接任何真机。
