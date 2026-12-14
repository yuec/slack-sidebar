// Slack private channels and multiparty DMs are different conversation types.
// A channel ID prefix alone cannot distinguish them.
const CHANNEL_TYPES = ['public_channel', 'private_channel'];
const USER_TYPES = [...CHANNEL_TYPES, 'mpim', 'im'];

export function conversationTypes(identity) {
  return identity.kind === 'user' ? USER_TYPES : CHANNEL_TYPES;
}

export function supportsConversation(identity, kind) {
  return conversationTypes(identity).includes(kind);
}

export function inboxKinds(identity) {
  return identity.kind === 'bot' ? CHANNEL_TYPES : null;
}

export function listJoinedChannels(db, identity, options) {
  return db.listIdentityChannels(identity.id, options)
    .filter((channel) => supportsConversation(identity, channel.kind));
}

export function getJoinedChannel(db, identity, channelId) {
  const channel = db.getIdentityChannel(identity.id, channelId);
  return channel && supportsConversation(identity, channel.kind) ? channel : null;
}
