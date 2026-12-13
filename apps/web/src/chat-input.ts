export interface ChatKeyEvent {
  key: string;
  shiftKey: boolean;
  nativeEvent?: { isComposing?: boolean };
  keyCode?: number;
}

export function shouldSendChatMessage(
  event: ChatKeyEvent,
  compositionActive: boolean,
) {
  return (
    event.key === "Enter" &&
    !event.shiftKey &&
    !compositionActive &&
    !event.nativeEvent?.isComposing &&
    event.keyCode !== 229
  );
}
