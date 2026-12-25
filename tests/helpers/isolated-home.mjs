import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// 测试与基准不得读取用户真实设置，也不得在真实记忆目录产生数据。
const home = mkdtempSync(join(tmpdir(), "pi-compact-test-home-"));
process.env.USERPROFILE = process.env.HOME = home;
delete process.env.PI_CODING_AGENT_DIR;
process.on("exit", () => rmSync(home, { recursive: true, force: true }));
