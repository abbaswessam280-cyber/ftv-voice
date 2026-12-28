// ... (الإبقاء على الأسطر السابقة كما هي) ...

mcWss.on(
  "connection",
  (ws) => {
    if (activeMcWs && activeMcWs !== ws) {
      try {
        activeMcWs.close();
      } catch (_) {}
    }
    activeMcWs = ws;
    mcState.mode = "ws";
    mcState.lastSync = Date.now();
    lastSentConnectedSig = "";

    let pendingTagReqId = null;

    // تأخير نصف ثانية للسماح باستقرار الاتصال قبل إرسال الأوامر
    setTimeout(() => {
      if (ws.readyState !== 1) return;
      sendMcCommand(
        ws,
        'tellraw @a {"rawtext":[{"text":"§a[المايك] §fتم ربط العالم بصفحة المايك بنجاح! اضغط على جهاز المايك أو اكتب §e!مايك"}]}'
      );
      sendMcCommand(ws, "scriptevent ftv:ws H|1");
      pushConnectedListToWs(true);
    }, 500);

    const pollTimer = setInterval(() => {
      if (ws.readyState !== 1) return;
      pendingTagReqId = sendMcCommand(ws, "tag @a list");
    }, 450);

    const heartbeatTimer = setInterval(() => {
      if (ws.readyState !== 1) return;
      sendMcCommand(ws, "scriptevent ftv:ws H|1");
    }, 3000);

    ws.on("message", (raw) => {
      try {
        const data = JSON.parse(raw.toString());
        if (
          data.header &&
          data.header.messagePurpose === "commandResponse"
        ) {
          if (data.header.requestId === pendingTagReqId) {
            mcState.lastSync = Date.now();
            mcState.mode = "ws";
            const statusMsg =
              (data.body &&
                (data.body.statusMessage || data.body.details)) ||
              "";
            const { newPlayers, newRooms } =
              parseTagsFromStatusMessage(statusMsg);
            mcState.players = newPlayers;
            mcState.rooms = newRooms;
            broadcastVoiceUpdates();
          }
        }
      } catch (_) {}
    });

    ws.on("close", () => {
      clearInterval(pollTimer);
      clearInterval(heartbeatTimer);
      if (activeMcWs === ws) {
        activeMcWs = null;
        if (mcState.mode === "ws") {
          mcState.mode = "none";
          mcState.players = new Map();
          broadcastVoiceUpdates();
        }
      }
    });
  }
);
