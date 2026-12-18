const MODEL_TOOL_NAME = /^[A-Za-z0-9_-]{1,64}$/;

/** 内部名（repo.list_files）↔ 模型可见名（repo__list_files）：点号→双下划线，非法字符→下划线。 */
export function toModelToolName(internalName: string): string {
  const mapped = internalName.replaceAll(".", "__").replace(/[^A-Za-z0-9_-]/g, "_");
  if (!MODEL_TOOL_NAME.test(mapped)) {
    throw new Error(`Tool name cannot be projected safely: ${internalName}`);
  }
  return mapped;
}

export function toInternalName(modelName: string): string {
  return modelName.replaceAll("__", ".");
}
