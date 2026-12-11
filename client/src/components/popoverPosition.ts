export interface PopoverPlacement {
  /** Смещение left относительно левого края триггера (.ssel), в px */
  left: number;
  /** Открывать вверх, если снизу не хватает места */
  up: boolean;
}

/**
 * Вычисляет положение выпадающего списка так, чтобы он никогда не вылезал
 * за правый/левый край экрана и не растягивал страницу по горизонтали.
 */
export function computePopoverPlacement(input: {
  triggerRect: { left: number; right: number; top: number; bottom: number };
  popWidth: number;
  popHeight: number;
  viewportWidth: number;
  viewportHeight: number;
  margin?: number;
}): PopoverPlacement {
  const { triggerRect, popWidth, popHeight, viewportWidth, viewportHeight } = input;
  const margin = input.margin ?? 12;

  const effectiveWidth = Math.min(popWidth, Math.max(0, viewportWidth - margin * 2));
  const maxLeft = Math.max(margin, viewportWidth - margin - effectiveWidth);

  // По умолчанию выравниваем по левому краю триггера; если упирается в правый край — выравниваем по правому краю триггера
  let viewportLeft = triggerRect.left;
  if (viewportLeft + effectiveWidth > viewportWidth - margin) {
    viewportLeft = triggerRect.right - effectiveWidth;
  }
  // Жёсткий зажим в границах вьюпорта (на случай узкого экрана)
  viewportLeft = Math.max(margin, Math.min(viewportLeft, maxLeft));

  const spaceBelow = viewportHeight - triggerRect.bottom - margin;
  const spaceAbove = triggerRect.top - margin;
  const neededH = Math.min(popHeight || 260, 280);
  const up = spaceBelow < neededH && spaceAbove > spaceBelow;

  return {
    left: Math.round(viewportLeft - triggerRect.left),
    up,
  };
}
