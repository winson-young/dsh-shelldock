# 参与贡献 ShellDock

感谢你愿意改进 ShellDock！提交 Issue 或 PR 前，请先看下面的约定。

## 开始之前

- 较大的功能或行为变更，请先开一个 Issue 说明场景与方案，达成一致后再动手，避免白做。
- 一次 PR 尽量只解决一件事；不要把重构、依赖升级和功能改动混在同一个 PR 里。
- 安全漏洞不要公开提 Issue，请按 [SECURITY.md](SECURITY.md) 私密报告。
- 参与贡献即表示你的代码按 [MIT 许可证](LICENSE) 授权。

## 开发环境

- Node.js 24（与仓库 CI 一致），npm
- 主要开发与验证平台是 Windows；Linux / macOS 相关行为也欢迎改进，请注明你实际验证过的环境
- 支持的 DSH 版本见 `package.json` 的 `engines.dsh`

```bash
npm ci
npm run build:client   # 修改 src/client 后重新生成 client.js
npm run check          # 语法与源码静态检查
npm test               # 单元测试（node --test）
```

浏览器类测试（`test/browser/`、`npm run test:browser`）需要本地运行中的 DSH 实例，不是 PR 的必过项；但界面改动请手动验证，并把结果写进 PR 描述。

## 分支与 PR

1. Fork 本仓库，从 `main` 切出主题分支，例如 `fix/upload-queue-reload` 或 `feat/xxx`。
2. 改完后运行 `npm run check` 和 `npm test`，把结果写进 PR 模板。
3. 向 `main` 提交 PR；CI 通过并有维护者 review 后合并。
4. 改了 `src/client/` 就要运行 `npm run build:client` 并一并提交生成的 `client.js`。

## 提交信息

采用 Conventional Commits，与现有历史保持一致：

- `fix: ...` 缺陷修复
- `feat: ...` 新功能
- `docs: ...` 文档
- `refactor: ...` / `test: ...` / `chore: ...`

## 发布（维护者）

1. 更新 `package.json` 的版本并提交到 `main`。
2. 在 GitHub 上创建并发布对应的 `vX.Y.Z` Release（tag 必须与 `package.json` 版本一致）。
3. `Publish to npm` workflow 会执行 `npm publish`；`prepublishOnly` 会自动重新构建 `client.js` 并跑完检查与测试，然后带 provenance 签名发布。
4. 若自动发布失败或需要补发，可在 Actions 页手动运行 `Publish to npm` 并选择对应的 tag。

npm 侧需先在包设置里配置 Trusted Publisher：GitHub 仓库 `winson-young/dsh-shelldock`、workflow 文件名 `publish.yml`，并允许 `npm publish` 操作。
