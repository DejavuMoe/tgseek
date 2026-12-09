import { messages } from "./define";

/** Generated settings forms (channel drivers, plugins). */
export const schema = messages({
  "schema.noFields": "这个配置没有可以填写的字段。",
  "schema.modeForm": "表单",
  "schema.default": "默认 {value}",
  "schema.listHint": "每行一项",
  "schema.jsonHint": "JSON 格式",
  "schema.integerNeeded": "需要一个整数。",
  "schema.numberNeeded": "需要一个数字。",
  "schema.outOfRange": "需要在 {min} 到 {max} 之间。",
  "schema.jsonObjectHint": "JSON 对象。没写的项使用默认值，不要在这里放密钥。",
}, {
  "schema.noFields": "This configuration has no fields to fill in.",
  "schema.modeForm": "Form",
  "schema.default": "default {value}",
  "schema.listHint": "One item per line",
  "schema.jsonHint": "JSON",
  "schema.integerNeeded": "A whole number is required.",
  "schema.numberNeeded": "A number is required.",
  "schema.outOfRange": "Must be between {min} and {max}.",
  "schema.jsonObjectHint": "A JSON object. Unset keys use their defaults; never put secrets here.",
});
