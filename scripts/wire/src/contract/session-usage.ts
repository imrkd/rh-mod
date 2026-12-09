import { createHash } from 'node:crypto';

const turnIdMax = 128;

/** An id within turnIdMax: itself when short enough, else a digest of it. */
export function boundedId(id: string): string {
  return id.length <= turnIdMax ? id : `sha256:${createHash('sha256').update(id).digest('hex')}`;
}
type Tokens = {
  input_tokens?: number;
  cached_input_tokens?: number;
  output_tokens?: number;
};

export type TurnUsage = Tokens & {
  turn_id: string;
  elapsed_ms: number;
  model?: string;
  model_usage?: (Tokens & { model: string })[];
};
