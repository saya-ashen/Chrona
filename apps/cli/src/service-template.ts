import { resolve, join } from "node:path";

export type ServicePlatform = "linux" | "darwin" | "win32";
export type ServiceOptions = { name?: string; host?: string; port?: string; dataDir?: string; publicUrl?: string; start?: boolean; dryRun?: boolean };
const xml = (value: string) => value.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
const string = (value: string) => `<string>${xml(value)}</string>`;
const shString = (value: string) => `'${value.replaceAll("'", "''")}'`;

export function serviceArguments(options: ServiceOptions) {
  const args = ["start", "--no-open"];
  for (const [flag, value] of [["--host", options.host], ["--port", options.port], ["--data-dir", options.dataDir && resolve(options.dataDir)],
    ["--public-url", options.publicUrl]]) {
    if (value !== undefined) args.push(`${flag}=${value}`);
  }
  return args;
}

export function serviceTemplate({ platform, name, label, logDir }: { platform: ServicePlatform; name: string; label: string; logDir: string },
  argv: string[], env: Record<string, string>, user: string) {
  if ([...argv, ...Object.values(env), logDir, user].some(value => Array.from(value).some(char => char < " "))) throw new Error("Service configuration contains control characters");
  const log = join(logDir, `${name}.log`), errors = join(logDir, `${name}.error.log`);
  if (platform === "linux") {
    const quoted = (value: string) => `"${value.replaceAll("\\", "\\\\").replaceAll('"', '\\"').replaceAll("%", "%%")}"`;
    return `[Unit]\nDescription=Chrona\n\n[Service]\nExecStart=:${argv.map(quoted).join(" ")}\n${Object.entries(env).map(([key, value]) => `Environment=${quoted(`${key}=${value}`)}\n`).join("")}Restart=on-failure\nRestartSec=2\nKillMode=mixed\nKillSignal=SIGTERM\nTimeoutStopSec=35\n\n[Install]\nWantedBy=default.target\n`;
  }
  if (platform === "darwin") {
    return `<?xml version="1.0" encoding="UTF-8"?>\n<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">\n<plist version="1.0"><dict>\n<key>Label</key>${string(label)}\n<key>ProgramArguments</key><array>${argv.map(string).join("")}</array>\n<key>EnvironmentVariables</key><dict>${Object.entries(env).map(([key, value]) => `<key>${key}</key>${string(value)}`).join("")}</dict>\n<key>RunAtLoad</key><true/>\n<key>KeepAlive</key><true/>\n<key>ExitTimeOut</key><integer>35</integer>\n<key>StandardOutPath</key>${string(log)}\n<key>StandardErrorPath</key>${string(errors)}\n</dict></plist>\n`;
  }
  const script = [...Object.entries(env).map(([key, value]) => `$env:${key} = ${shString(value)}`),
    `& ${argv.map(shString).join(" ")} >> ${shString(log)} 2>> ${shString(errors)}`, "exit $LASTEXITCODE"].join("\r\n");
  return `<?xml version="1.0" encoding="UTF-8"?>\n<Task version="1.2" xmlns="http://schemas.microsoft.com/windows/2004/02/mit/task">\n<Triggers><LogonTrigger><Enabled>true</Enabled><UserId>${xml(user)}</UserId></LogonTrigger></Triggers>\n<Principals><Principal id="Chrona"><UserId>${xml(user)}</UserId><LogonType>InteractiveToken</LogonType><RunLevel>LeastPrivilege</RunLevel></Principal></Principals>\n<Settings><MultipleInstancesPolicy>IgnoreNew</MultipleInstancesPolicy><DisallowStartIfOnBatteries>false</DisallowStartIfOnBatteries><StopIfGoingOnBatteries>false</StopIfGoingOnBatteries><ExecutionTimeLimit>PT0S</ExecutionTimeLimit><RestartOnFailure><Interval>PT1M</Interval><Count>3</Count></RestartOnFailure></Settings>\n<Actions Context="Chrona"><Exec><Command>powershell.exe</Command><Arguments>-NoLogo -NoProfile -NonInteractive -WindowStyle Hidden -EncodedCommand ${Buffer.from(script, "utf16le").toString("base64")}</Arguments></Exec></Actions>\n</Task>\n`;
}

export function chooseServiceCommand(operation: string, name: string): string[][] {
  const task = ["/tn", name];
  const end = ["/end", ...task], start = ["/run", ...task];
  switch (operation) {
    case "start": return [start];
    case "stop": return [end];
    case "restart": return [end, start];
    case "uninstall": return [end, ["/delete", ...task, "/f"]];
    default: return [["/query", ...task, "/v", "/fo", "list"]];
  }
}
