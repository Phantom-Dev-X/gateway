import { AuthMetaChat, hasMetaLoginCookies, missingMetaLoginMessage } from "../meta-login";
import type { MetaMode } from "../meta-anon";
import type { MetaAnonClient } from "../meta-anon";
import { MetaChatProvider } from "./meta-chat-provider";

/**
 * Meta AI with the user's own meta.ai login, Thinking mode on.
 *
 * Why logged in: anonymous gets the same model (measured: it names Muse Spark 1.3), but the
 * account is what unlocks image generation and a higher free allowance. Why Thinking: it is the
 * composer's slow mode, and it is the one Meta exposes over this protocol.
 *
 * The trade is real and is repeated in the command that sets it up: cookies expire, and every
 * conversation created here lands in that account's history, so it wants a throwaway account.
 */
export class MetaLoginProvider extends MetaChatProvider {
  constructor(makeClient?: () => MetaAnonClient, mode: MetaMode = "thinking") {
    super({
      backend: "meta_login",
      label: mode === "thinking" ? "Meta AI · thinking (your account)" : "Meta AI · instant (your account)",
      modelName: mode === "thinking" ? "Meta AI Thinking (logged in)" : "Meta AI Instant (logged in)",
      where: "Meta AI (logged in)",
      makeClient: makeClient || (() => new AuthMetaChat(mode === "instant" ? "instant" : "thinking")),
      unavailable: () => (hasMetaLoginCookies() ? null : missingMetaLoginMessage()),
    });
  }
}
