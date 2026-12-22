import type { InstalledPluginRecord } from "@prismux/protocol";

// 权限来自安装器已审计的清单，插件运行时导出的同名字段不能为自己授权。
export function allowApprovalBridge(record: InstalledPluginRecord | undefined): boolean {
  return Boolean(
    record?.enabled &&
    record.distribution === "managed" &&
    record.packageName === "prismux-plugin-atoll" &&
    record.manifest.id === "atoll" &&
    record.manifest.modelVisible === false &&
    record.manifest.realms.includes("daemon") &&
    record.manifest.permissions.includes("approvals:respond") &&
    record.manifest.permissions.includes("network:outbound") &&
    record.manifest.permissions.includes("fs:read"),
  );
}
