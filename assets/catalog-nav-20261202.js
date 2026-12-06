document.addEventListener('pointerenter', event => {
  const anchor = event.target;
  const pointerType = event.pointerType;
  if (!anchor.matches?.('.hh-desktop-nav .hh-nav-split > a') || !['mouse', 'pen'].includes(pointerType)) return;
  const trigger = anchor.nextElementSibling;
  // Let the current header finish handling the real hover before opening its submenu.
  setTimeout(() => {
    if (anchor.matches(':hover')) trigger.dispatchEvent(new PointerEvent('pointerenter', { pointerType }));
  }, 0);
}, true);
