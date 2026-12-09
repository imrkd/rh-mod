// Parameters this gateway sends to Codex's app server.
export const initializeParams = (version: string) => ({ clientInfo: { name: 'rh-mod', version }, capabilities: { experimentalApi: true } });

const textInput = (text: string) => [{ type: 'text', text, text_elements: [] }];

export const turnStartParams = (threadId: string, text: string, clientId: string, mode: Record<string, unknown> = {}) => ({ threadId, input: textInput(text), clientUserMessageId: clientId, ...mode });

export const turnInterruptParams = (threadId: string, turnId: string) => ({ threadId, turnId });
