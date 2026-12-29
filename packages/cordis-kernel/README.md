# Cordis 插件运行时

安装器校验归档并生成安装记录。宿主负责校验入口、分配能力和回收资源。插件侧的清单、路由或消息不能自行扩大授权。插件作者可查阅[插件开发指南](../../docs/plugins/plugin-development-guide.md)。

## 挂载

接入已安装插件时，直接把宿主的安装记录和该插件的凭据句柄传给 `mountInstalledPlugin`。不要在宿主预先导入插件代码。

```ts
const host = new CordisPluginHost("daemon", { pluginDataRoot, adapters });
await host.mountInstalledPlugin(record, credentials);
await host.unmountPlugin(record.manifest.id, { reason: "disable" });
```

- 每次挂载创建一个独立的 Node.js Worker，模块求值、`apply`、回调和清理均在该线程执行。卸载时逆序释放资源并终止线程。重载会创建新的模块缓存和回调表，旧路由无法调用新实例。
- 原有 `mountPlugin(record, module, credentials)` 接口继续可用。Daemon 的私有 `pmx_plug_gen` 导入只返回延迟加载入口，保留宿主按插件包装的上下文。解析已声明的磁盘入口失败会中止挂载。
- 没有磁盘入口的宿主内存模块仅用于受信的嵌入代码和测试。其闭包在宿主执行，同步调用有执行时限，异步调用有等待时限。异步恢复后进入的死循环无法由宿主计时器抢占。禁止通过这条路径接入第三方代码。

## 能力边界

宿主保留实际凭据句柄、路由表、Hook 和声明式面板。Worker 通过消息传递参数、结果及回调编号。同步注册只在 Worker 内等待，宿主继续处理其他请求。路由受插件 ID 约束，只有订阅权限的 Hook 不能拦截或改写输入。

社区插件使用 ESM。模块加载限定在安装目录和获准的内置模块中。文件接口按 `fs:read` 和 `fs:write` 分开授权，安装目录只读，写入限于各自的数据目录。出站请求使用 `fetch`，入站请求可通过宿主路由处理。直接使用双向套接字需要同时声明入站和出站权限。

通过安装校验的官方插件按需使用额外能力，包括 QQ 的本地客户端管理、Atoll 的本机审批接口和伴宠的私有数据目录。插件 ID 本身不能获得这些能力。Worker 共享宿主进程，Node 权限、模块限制和堆上限无法提供操作系统级隔离，尤其要审查能启动子进程的官方插件。

## 时限和故障处理

可通过 `CordisPluginHostOptions.isolation` 设置以毫秒为单位的正整数时限。

| 选项                 | 默认值 | 适用范围                                                 |
| -------------------- | -----: | -------------------------------------------------------- |
| `startupTimeoutMs`   | 15 000 | 模块加载及 `apply`                                       |
| `callTimeoutMs`      | 30 000 | 单次回调，包括异步定时任务。已校验的官方插件默认 150 000 |
| `heartbeatTimeoutMs` | 10 000 | 检测无在途请求时的事件循环阻塞                           |
| `disposeTimeoutMs`   |  3 000 | 同次卸载的插件清理回调共用。已校验的 QQ 默认 20 000      |

超时、线程崩溃或心跳中断会终止本次挂载，拒绝在途调用，清除宿主注册项。排查时结合 `getActiveResourceCounts()`、`getDeclarativeRuntimeCounts()` 和宿主日志检查回收情况。

## 本地验证

```sh
pnpm --filter @prismux/protocol build
pnpm --filter @prismux/cordis-kernel build
pnpm --filter @prismux/cordis-kernel test
```
