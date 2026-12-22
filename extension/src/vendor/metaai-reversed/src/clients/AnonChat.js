const {randomUUID} = require("crypto");
const {BaseChat} = require("./BaseChat");
const {graphql, DOC_IDS} = require("../http/graphql");

// Logged-out chat. meta.ai lets anyone chat without an account: the page calls
// the `createTempUser` mutation, which needs no cookies at all and returns an
// `ecto1:` access token plus a temporary user id. That token then
// authenticates the DGW socket exactly like a logged-in one, with the request
// marked USER_TYPE_LOGGED_OUT / "Abra Web Temp User Key".
//
// One instance = one temp user, created on the first complete() and reused
// after (like one browser tab). Logged out, the model answers text only —
// image requests come back as prose without an image.
class AnonChat extends BaseChat {
  constructor({mode, dispatcher} = {}) {
    super({mode, dispatcher});
    this._identity = null;
  }

  // Become a different anonymous visitor.
  resetSession() {
    this._identity = null;
    this._conversations.clear();
    this._sessionId = randomUUID();
  }

  async _getIdentity({refresh = false} = {}) {
    if (this._identity && !refresh) return this._identity;
    const data = await graphql(DOC_IDS.createTempUser, {}, {dispatcher: this._dispatcher});
    const user = data && data.createTempUser;
    if (!user || !user.success || !user.accessToken || !user.abraUserId) {
      // Local patch: Meta puts the real reason in errorMessage ("This service is not available in
      // your region."), and errorType is just UNKNOWN_ERROR. Keeping only the type threw away the
      // one sentence that tells the user what to do.
      const type = (user && user.errorType) || "no access token in response";
      const detail = user && user.errorMessage ? ` — ${String(user.errorMessage).replace(/\s+/g, " ").slice(0, 300)}` : "";
      throw new Error(`createTempUser failed: ${type}${detail}`);
    }
    this._identity = {userId: user.abraUserId, accessToken: user.accessToken, loggedOut: true};
    return this._identity;
  }
}

module.exports = {AnonChat};
