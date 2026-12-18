import { Type, type TSchema } from "typebox";

/** 工作区内相对路径：不以 / 或盘符开头，不含 ..，允许子目录（a/b.ts）。 */
export const RelativePath = () =>
  Type.String({
    pattern: "^(?!/)(?!\\.\\.(?:/|$))[^\\u0000]+(?<!/)$",
    description: "工作区内相对路径（禁止绝对路径与 .. 上跳）",
  });

/** 纯文件/目录名或简单相对路径子串，用于匹配过滤。 */
export const MatchPattern = () =>
  Type.String({ minLength: 1, maxLength: 128, description: "子串匹配条件（如 .ts、login）" });

export const Limit = (max: number) =>
  Type.Integer({ minimum: 1, maximum: max, description: `数量上限（1-${max}）` });

/** 从参数中取必填字符串；缺省/类型不符由 typebox 先拦，这里只做窄化收口。 */
export function requiredString(args: Record<string, unknown>, key: string): string {
  const value = args[key];
  if (typeof value !== "string" || value.length === 0) {
    throw new Error(`参数 ${key} 必须是非空字符串`);
  }
  return value;
}

export function optionalString(args: Record<string, unknown>, key: string): string | undefined {
  const value = args[key];
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

export function optionalInteger(args: Record<string, unknown>, key: string): number | undefined {
  const value = args[key];
  return typeof value === "number" && Number.isInteger(value) ? value : undefined;
}

export function schemaProperties(schema: TSchema): Record<string, TSchema> {
  return (schema as { properties?: Record<string, TSchema> }).properties ?? {};
}
