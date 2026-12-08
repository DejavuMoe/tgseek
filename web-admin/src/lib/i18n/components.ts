import { messages } from "./define";

/** Strings of the shared building blocks (chart, file picker, select…). */
export const components = messages({
  "chart.empty": "这段时间没有数据",
  "chart.aria": "用量趋势：合计 {total} {unit}",
  "file.label": "点击选择或拖入文件",
  "file.rejected": "不支持这个文件类型：{name}",
  "file.selected": "已选择 {name}，点击重新选择",
  "file.replace": "点击或拖入可替换",
  "file.drop": "松开即可读取",
  "file.clear": "清除所选文件",
  "select.placeholder": "请选择",
  "select.empty": "没有可选项",
  "copy.label": "复制",
}, {
  "chart.empty": "No data in this period",
  "chart.aria": "Usage trend: {total} {unit} in total",
  "file.label": "Click to choose or drop a file",
  "file.rejected": "This file type is not supported: {name}",
  "file.selected": "Selected {name}. Click to choose again",
  "file.replace": "Click or drop to replace",
  "file.drop": "Release to read it",
  "file.clear": "Clear the selected file",
  "select.placeholder": "Select…",
  "select.empty": "No options",
  "copy.label": "Copy",
});
