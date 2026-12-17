/**
 * The models shown in Kairo's model picker, in display order.
 *
 * `id` is the model group the local gateway routes on (it picks the actual provider/model).
 * `label` is what the user sees. To rename, reorder or add a model, edit only this list.
 */
export type GatewayModel = "OPUS" | "SONNET" | "HAIKU" | "META";

export interface ModelInfo {
  id: GatewayModel;
  label: string;
  /** Two-letter badge shown in the picker. */
  sigil: string;
  blurb: string;
}

export const MODELS: readonly ModelInfo[] = [
  { id: "META", label: "Meta AI (experimental)", sigil: "WA", blurb: "WhatsApp via Studio Bot · sends context to Meta" },
  { id: "OPUS", label: "Optus", sigil: "OP", blurb: "Fast analysis & coordination" },
  { id: "SONNET", label: "Sonnet", sigil: "SN", blurb: "Reasoning & implementation" },
  { id: "HAIKU", label: "Haiku", sigil: "HK", blurb: "Focused tasks & verification" },
];

export const DEFAULT_MODEL: GatewayModel = "OPUS";

export function isGatewayModel(value: unknown): value is GatewayModel {
  return MODELS.some((m) => m.id === value);
}

export function modelLabel(id: string | undefined): string {
  return MODELS.find((m) => m.id === id)?.label ?? String(id ?? "");
}
