// Antigravity runs PreInvocation and PostInvocation on either side of one
// model call. A correction waits for that boundary inside the original turn.
export function antigravitySteering(events) {
  let session, pending;
  return {
    bind(id, available) {
      session = id;
      events.steering?.(message => {
        if (!available) return {state:'inactive', detail:'Antigravity could not open its invocation hook in this workspace. Send a follow-up after this turn ends.'};
        return new Promise(resolve => { pending = {message, resolve}; });
      });
    },
    invocation(event) {
      if (!pending || !session || event.conversationId !== session) return '';
      if (event.hookEventName === 'PreInvocation' && pending.invocation === undefined) {
        pending.invocation = event.invocationNum;
        return pending.message;
      }
      if (event.hookEventName === 'PostInvocation' && pending.invocation === event.invocationNum) {
        // PostInvocation reports the native conversation's latest user input.
        pending.resolve(event.lastUserInput === pending.message ? 'accepted' : 'unconfirmed');
        pending = null;
      }
      return '';
    },
    close() {
      events.steering?.(undefined);
      pending?.resolve(pending.invocation === undefined ? 'inactive' : 'unconfirmed');
      pending = null;
      session = null;
    },
  };
}
