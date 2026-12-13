import { useEffect, useId, useRef, useState, type KeyboardEvent } from 'react';

/** Keep keyboard selection in the input; choosing an Agent never submits the form. */
export function useMentionNavigation<T extends { id: string }>(
  open: boolean,
  options: T[],
  close: () => void,
  choose: (option: T) => void,
) {
  const listId = useId(), list = useRef<HTMLDivElement>(null);
  const [cursor, setCursor] = useState('');
  const index = Math.max(0, options.findIndex(option => option.id === cursor));
  const active = open ? options[index] : undefined;
  const optionId = (id: string) => `${listId}-${encodeURIComponent(id)}`;

  useEffect(() => {
    if (!open) setCursor('');
    const menu = list.current;
    const selected = menu?.querySelector<HTMLElement>('[aria-selected="true"]');
    if (!menu || !selected) return;
    const bounds = menu.getBoundingClientRect(), row = selected.getBoundingClientRect();
    if (row.top < bounds.top) menu.scrollTop -= bounds.top - row.top;
    else if (row.bottom > bounds.bottom) menu.scrollTop += row.bottom - bounds.bottom;
  }, [open, active?.id]);

  function onKeyDown(event: KeyboardEvent<HTMLTextAreaElement>) {
    if (!open || event.nativeEvent.isComposing || event.keyCode === 229) return false;
    if (event.key === 'Escape') {
      event.preventDefault(); event.stopPropagation(); close(); return true;
    }
    if (!event.shiftKey && !event.altKey && !event.ctrlKey && !event.metaKey &&
      (event.key === 'ArrowDown' || event.key === 'ArrowUp')) {
      event.preventDefault();
      if (options.length) setCursor(options[(index + (event.key === 'ArrowDown' ? 1 : -1) + options.length) % options.length].id);
      return true;
    }
    if (event.key === 'Enter' && !event.shiftKey) {
      event.preventDefault(); if (active) choose(active); return true;
    }
    return false;
  }

  return { listId, list, optionId, activeId: active?.id, onKeyDown,
    activate: setCursor, reset: () => setCursor(''),
    inputProps: {
      'aria-autocomplete': 'list' as const,
      'aria-haspopup': 'listbox' as const,
      'aria-controls': open && options.length ? listId : undefined,
      'aria-activedescendant': active ? optionId(active.id) : undefined,
    },
  };
}
