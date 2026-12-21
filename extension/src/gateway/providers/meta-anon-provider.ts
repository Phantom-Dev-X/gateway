import { AnonMetaChat, type MetaAnonClient } from "../meta-anon";
import { MetaChatProvider } from "./meta-chat-provider";

export { joinCandidates, joinCut, MetaChatProvider } from "./meta-chat-provider";
export type { MetaChatConfig } from "./meta-chat-provider";
export { closeTruncatedJson, isCutOffJson, repairJsonText } from "../meta-anon";

/**
 * Meta AI, anonymously — no Chrome, no account, no cookie, nothing to get rate limited by
 * account. Shares every transport-level fix (JSON repair, tail restore, continuation stitching,
 * chunked long files, one conversation per chat) with the logged-in model below it.
 */
export class MetaAnonProvider extends MetaChatProvider {
  constructor(makeClient: () => MetaAnonClient = () => new AnonMetaChat()) {
    super({
      backend: "meta_anon",
      label: "Meta AI · anonymous",
      modelName: "Meta AI (anonymous)",
      where: "Meta AI (anonymous)",
      makeClient,
    });
  }
}
