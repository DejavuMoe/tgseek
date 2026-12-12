/**
 * How the scripted models of the end-to-end tests deal with deferred tool
 * groups (MG-5): a tool that is not attached to the request but listed in a
 * group of `tool_load` is reached the way a real model reaches it, by loading
 * the group first.
 */
type OfferedTool = { function: { name: string; description?: string } };

const TOOL_LOAD = "tool_load";
const LOAD_CALL_PREFIX = "call_load_";

/** The groups `tool_load` lists in a request, with the tools of each. */
function deferredGroups(tools: readonly OfferedTool[] | undefined): Array<{ group: string; tools: string[] }> {
  const description = tools?.find((tool) => tool.function.name === TOOL_LOAD)?.function.description ?? "";
  return description.split("\n").flatMap((line) => {
    const match = /^- (\S+?)(?: \([^)]*\))?: (.+)$/.exec(line);
    return match ? [{ group: match[1]!, tools: match[2]!.split(", ").map((name) => name.trim()) }] : [];
  });
}

/** Every tool the caller of a request can use: the attached ones and those of the groups it can load. */
export function reachableTools(tools: readonly OfferedTool[] | undefined): string[] {
  const attached = (tools ?? []).map((tool) => tool.function.name).filter((name) => name !== TOOL_LOAD);
  return [...attached, ...deferredGroups(tools).flatMap((group) => group.tools)];
}

/** The tools attached to a request itself, `tool_load` included. */
export function attachedTools(tools: readonly OfferedTool[] | undefined): string[] {
  return (tools ?? []).map((tool) => tool.function.name);
}

/** The call that attaches the group holding `name`, or null when `name` is attached already or not reachable. */
export function loadCall(tools: readonly OfferedTool[] | undefined, name: string, id: string) {
  if ((tools ?? []).some((tool) => tool.function.name === name)) return null;
  const group = deferredGroups(tools).find((item) => item.tools.includes(name))?.group;
  return group ? { id: `${LOAD_CALL_PREFIX}${id}`, type: "function", function: { name: TOOL_LOAD, arguments: JSON.stringify({ group }) } } : null;
}

/** Whether a message is the result of such a call: it is not a step of a test's script. */
export function isLoadResult(message: { role: string }): boolean {
  return message.role === "tool" && String((message as { tool_call_id?: unknown }).tool_call_id ?? "").startsWith(LOAD_CALL_PREFIX);
}
