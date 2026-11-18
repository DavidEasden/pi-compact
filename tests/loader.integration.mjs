import assert from "node:assert/strict";
import { cpSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const projectRoot = fileURLToPath(new URL("..", import.meta.url));

// 模拟 npm 安装后的扩展包：只复制发布文件，不带 node_modules 和 peer 依赖。
const copyInstalledPackage = (root) => {
  const packageDir = join(root, "pi-compact");
  mkdirSync(packageDir, { recursive: true });
  cpSync(join(projectRoot, "index.ts"), join(packageDir, "index.ts"));
  cpSync(join(projectRoot, "src"), join(packageDir, "src"), { recursive: true });
  cpSync(join(projectRoot, "package.json"), join(packageDir, "package.json"));
  return join(packageDir, "index.ts");
};

test("虚拟模块运行时缺少 peer 依赖也能加载扩展", async () => {
  const root = mkdtempSync(join(tmpdir(), "pi-compact-loader-"));
  const previousBundledNode = globalThis.PI_BUNDLED_NODE;
  globalThis.PI_BUNDLED_NODE = true;
  try {
    const entry = copyInstalledPackage(root);
    const { discoverAndLoadExtensions } = await import("@earendil-works/pi-coding-agent");
    const result = await discoverAndLoadExtensions([entry], root, join(root, "agent"));
    assert.deepEqual(result.errors, []);
    assert.equal(result.extensions.length, 1);
  } finally {
    if (previousBundledNode === undefined) delete globalThis.PI_BUNDLED_NODE;
    else globalThis.PI_BUNDLED_NODE = previousBundledNode;
    rmSync(root, { recursive: true, force: true });
  }
});
