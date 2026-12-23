import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { GatewayError } from './errors.js';

// Official sidecar timeouts arrive as successful JSON-RPC responses containing
// this exact plain-text envelope, not as SDK timeout exceptions. The plugin
// task is still running, so the caller must retire its browser before yielding.
export function isUpstreamTaskTimeout(result: CallToolResult): boolean {
  return result.content.some(item => item.type === 'text' &&
    /^Tool execution failed: Error: Task [0-9a-f-]+ timed out after \d+(?:\.\d+)? seconds$/i.test(item.text));
}

// The official server can reject a dispatched task before the SDK timeout.
// Match only transport messages. A script exception has a separate envelope.
export function lostTask(result: CallToolResult): boolean {
  return isUpstreamTaskTimeout(result) || result.content.some(item => item.type === 'text' && [
    'Tool execution failed: Error: The plugin connection closed before the task finished.',
    'Tool execution failed: Error: MCP server is shutting down.',
    'Tool execution failed: Error: Plugin bridge is shutting down; task outcome may be unknown',
  ].includes(item.text));
}

// A notice can precede *successful* JSON or image data, even on an internal
// identity probe. Never consume it as a transient failure and silently retry.
export function persistenceError(result: CallToolResult): GatewayError | undefined {
  const notice = result.content.find(c => c.type === 'text' && c.text.startsWith('WARNING: CHANGES WERE ROLLED BACK.'));
  const failure = result.content.find(c => c.type === 'text' && c.text.startsWith('Tool execution failed:'));
  const message = failure?.type === 'text' ? failure.text.replace(/^Tool execution failed: (?:PluginTaskError|Error): Error handling task: /, '') : '';
  if (notice?.type === 'text' || /^Changes were rolled back\b/.test(message)) {
    return new GatewayError('CHANGES_ROLLED_BACK',
      'Penpot reverted changes. This call may have run on reverted data. Open a fresh handle and read back affected shapes before continuing.', true,
      notice?.type === 'text' ? { notice: notice.text.trim() } : undefined);
  }
  if (/^(Changes could not be saved\b|Timed out waiting for changes to be saved\b)/.test(message)) {
    return new GatewayError('SAVE_UNCONFIRMED',
      'The plugin could not confirm saving. Open a fresh handle and inspect saved data before editing. Do not replay the script.', true);
  }
}

// Released official MCP catches tool exceptions into TextResponse without
// setting isError. Preserve the useful message, but restore MCP error semantics.
// A user returning the same string is JSON-wrapped under `result`, so it does
// not match this transport-level prefix.
export function normalizeUpstreamResult(result: CallToolResult): CallToolResult {
  const failed = result.content.find(item => item.type === 'text' && item.text.startsWith('Tool execution failed:'));
  if (failed?.type !== 'text') return result;
  const message = failed.text.slice('Tool execution failed:'.length).trim().replace(/^PluginTaskError: /, '');
  const permission = /^(?:Error: )?(?:Error handling task: )?Permission ([a-z]+:[a-z]+) is not granted$/.exec(message)?.[1];
  const syntax = /^(?:Error: )?(?:Error handling task: )?(?:SyntaxError: |Unexpected token\b|Unexpected end of input\b)/.test(message);
  const busy = message.startsWith('Request denied, it did not run: this Penpot tab is already running another MCP request.');
  const unavailable = /^(?:Error: )?(?:The Penpot plugin tab (?:has been frozen|appears to be suspended)|No Penpot sessions are connected\.|Multiple Penpot sessions are connected\.|Penpot session ".*" is not connected for this user\.|Plugin instance is disconnected\.)/.test(message);
  const guidance = busy || unavailable ? {
    code: busy ? 'BUSY' : 'PLUGIN_UNAVAILABLE', outcomeUnknown: false,
    message: busy ? 'The plugin is busy. This request did not run. Wait for the previous request to finish.'
      : 'The managed plugin is unavailable. This request did not run. Open the document again to recheck the connection.',
  } : permission ? {
    code: 'PLUGIN_PERMISSION_DENIED', permission, partialEditsPossible: true,
    message: 'This Penpot MCP plugin has not granted this permission. Avoid the denied API; file edit access is a separate check. Inspect any earlier edits in this script before retrying.',
  } : syntax ? {
    code: 'SCRIPT_SYNTAX_ERROR', partialEditsPossible: true,
    details: { upstreamMessage: message },
    message: 'JavaScript reported a syntax error. Check the script syntax and use smaller chunks. Inspect earlier edits before retrying: code can also throw SyntaxError at runtime.',
  } : undefined;
  return { ...result, isError: true, ...(guidance ? {content: result.content.map(item => item === failed ? {type: 'text' as const, text: JSON.stringify(guidance)} : item)} : {}) };
}
