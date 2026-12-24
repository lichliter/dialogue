const id = "lcmiidahgegoegibgkhnhbjjbicfljfi";
export const origin = "chrome-extension://" + id;

// Chrome exposes toolbar popups as separate DevTools targets.
export async function popupEvaluator(cdp, tabId, until) {
  const find = async () => (await cdp.send("Target.getTargets")).targetInfos
    .find(info => info.url === origin + "/popup.html");
  if (!(await find())) await cdp.send("Extensions.triggerAction", {id, targetId: tabId});
  const {targetId} = await until(find, "toolbar popup");
  const {sessionId} = await cdp.send("Target.attachToTarget", {targetId});
  let seq = 0;
  return async expression => {
    const commandId = ++seq;
    return new Promise((resolve, reject) => {
      function finish() {
        clearTimeout(timer);
        cdp.off("Target.receivedMessageFromTarget", receive);
      }
      function receive(event) {
        if (sessionId !== event.sessionId) return;
        const msg = JSON.parse(event.message);
        if (msg.id !== commandId) return;
        finish();
        if (msg.error || msg.result?.exceptionDetails) reject(new Error("Toolbar popup evaluation failed"));
        else resolve(msg.result.result.value);
      }
      const timer = setTimeout(() => {
        finish();
        reject(new Error("Popup command timed out"));
      }, 4000);
      cdp.on("Target.receivedMessageFromTarget", receive);
      cdp.send("Target.sendMessageToTarget", {sessionId, message: JSON.stringify({
        id: commandId, method: "Runtime.evaluate", params: {expression, returnByValue: true, userGesture: true}
      })}).catch(() => {
        finish();
        reject(new Error("Toolbar popup disconnected"));
      });
    });
  };
}
