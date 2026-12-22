import type { InstalledPluginRecord } from "@prismux/protocol";

export const OFFICIAL_ATOLL_PLUGIN_ID = "atoll" as const;
export const OFFICIAL_ATOLL_PACKAGE_NAME = "@prismux/plugin-atoll" as const;

// 权限来自安装器已审计的受管清单，仅放行官方包身份 @prismux/plugin-atoll；
// 旧版手动导入包名或同名第三方插件一律拒绝，插件运行时导出的同名字段也不能为自己授权。
export function allowApprovalBridge(record: InstalledPluginRecord | undefined): boolean {
  return Boolean(
    record?.enabled &&
    record.distribution === "managed" &&
    record.packageName === OFFICIAL_ATOLL_PACKAGE_NAME &&
    record.manifest.id === OFFICIAL_ATOLL_PLUGIN_ID &&
    record.manifest.modelVisible === false &&
    record.manifest.realms.includes("daemon") &&
    record.manifest.permissions.includes("approvals:respond") &&
    record.manifest.permissions.includes("network:outbound") &&
    record.manifest.permissions.includes("fs:read"),
  );
}
