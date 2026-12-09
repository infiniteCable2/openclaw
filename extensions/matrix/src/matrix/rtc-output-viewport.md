# Avatar tile negotiation

The shared Talk viewport describes the visible destination in physical pixels after layout. The receiving client measures its avatar tile after rotation, split-screen changes and picture-in-picture transitions. Camera pixels describe a separate input. Width greater than height indicates a landscape tile, equal sides a square tile.

On MatrixRTC a capable device sets `io.openclaw.avatar.viewport.v1: true` in its membership application data. The gateway offers support on the verified encrypted `io.openclaw.conversation.media` device channel for a configured avatar and a compatible native bridge. The offer contains `version: 1`, `type: "viewport-offer-v1"`, `direction: "output"`, `medium: "avatar"`, `room_id` and a fresh `talk_session_id`. The client echoes the room and session from this offer. For example:

```json
{
  "version": 1,
  "room_id": "!example:example.org",
  "talk_session_id": "session-from-offer",
  "direction": "output",
  "medium": "avatar",
  "type": "viewport",
  "viewport": {
    "type": "viewport-v1",
    "generation": 1,
    "available": true,
    "presentation": "full",
    "width": 360,
    "height": 640
  }
}
```

Coalesce visible layout changes over at least 100 ms. Use increasing generations within one session. Hide immediately with a new generation and `available: false`, omitting dimensions and presentation. A `viewport-ack-v1` reply carries the applied generation, availability and effective dimensions. Use a fresh generation to reconfirm an unacknowledged request. Scope received acknowledgements to the same verified device, room, session and requested generation. Remote decoded frames provide the separate evidence of actual playback. A layout change can replace the remote video publication. Keep the existing audio subscription while attaching the new video track.

The configured Talk speech agent's `videoOutput.mode: "follow-camera"` continues to use the admitted caller's camera demand. Setting `videoOutput.allowAvatarRequests: true` additionally permits explicit avatar requests while the camera is off. Camera access, microphone access and source identity follow their existing admission rules. For clients without this negotiation, the configured camera-following publication keeps its default square frames.

Native gateway-relay clients advertise both `media-availability-v1` and `viewport-v1` in `talk.session.create`. When the session returns `media.viewportV1: true`, send the shared viewport fields directly in `talk.session.media` with `sessionId`, `direction: "output"` and `medium: "avatar"`. The RPC responds to the request. Subsequent `talk.event` messages carry the renderer's `avatarViewport` confirmation and `avatarFrame` JPEGs on the owning connection. Use the stream ID, generation and 24 kHz sample clock to associate frames. `avatarUnavailable` signals a rendering failure.
