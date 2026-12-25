/** Official 16x16 1px outline SVG icons aligned with DSH tool-row styling. */

import React from 'react';

const h = React.createElement;

export function outlineIcon(nodes, size = 14, className, key) {
  return h(
    'svg',
    {
      width: size,
      height: size,
      viewBox: '0 0 16 16',
      fill: 'none',
      xmlns: 'http://www.w3.org/2000/svg',
      'aria-hidden': 'true',
      strokeWidth: 1,
      className,
      key,
    },
    ...nodes,
  );
}

export function outlinePath(d, extra) {
  return h('path', { d, stroke: 'currentColor', ...(extra === undefined ? {} : extra) });
}

export function chevronIcon(open, className, key) {
  return outlineIcon(
    [
      open
        ? outlinePath('M12 10L8.70711 6.70711C8.31658 6.31658 7.68342 6.31658 7.29289 6.70711L4 10')
        : outlinePath('M4 6L7.29289 9.29289C7.68342 9.68342 8.31658 9.68342 8.70711 9.29289L12 6'),
    ],
    14,
    className,
    key,
  );
}

export function inspectIcon(size = 12) {
  return outlineIcon(
    [
      outlinePath('M5 4.5 1.5 8 5 11.5 M11 4.5 14.5 8 11 11.5 M9.4 3.5 6.6 12.5', {
        strokeWidth: 1.3, strokeLinecap: 'round', strokeLinejoin: 'round',
      }),
    ],
    size,
  );
}

export function copyIcon(size = 12) {
  return outlineIcon(
    [
      outlinePath('M5.5 5.5H12.5V12.5H5.5V5.5Z', { strokeLinejoin: 'round' }),
      outlinePath('M3.5 10.5H2.5V2.5H10.5V3.5', { strokeLinejoin: 'round' }),
    ],
    size,
  );
}

export function checkIcon(size = 12) {
  return outlineIcon([outlinePath('M3.5 8.5L6.5 11.5L12.5 4.5', { strokeLinecap: 'round', strokeLinejoin: 'round' })], size);
}

export function toolIcon(toolName) {
  if (toolName === 'fofa_query') {
    return outlineIcon(
      [
        outlinePath(
          'M6.58727 11.8586C9.55061 11.8586 11.9529 9.45637 11.9529 6.49304C11.9529 3.5297 9.55061 1.12744 6.58727 1.12744C3.62394 1.12744 1.22168 3.5297 1.22168 6.49304C1.22168 9.45637 3.62394 11.8586 6.58727 11.8586Z',
        ),
        outlinePath('M10.2991 10.3933L14.7783 14.8725'),
      ],
      14,
    );
  }
  if (toolName === 'fofa_collect') {
    return outlineIcon(
      [
        outlinePath('M8 1.95317V10.0469'),
        outlinePath('M4.25 6.29688L8 10.0469L11.75 6.29688'),
        outlinePath(
          'M1.5 10.0469V13.158C1.5 13.3937 1.60536 13.6198 1.79289 13.7865C1.98043 13.9532 2.23478 14.0469 2.5 14.0469H13.5C13.7652 14.0469 14.0196 13.9532 14.2071 13.7865C14.3946 13.6198 14.5 13.3937 14.5 13.158V10.0469',
        ),
      ],
      14,
    );
  }
  if (toolName === 'fofa_scout') {
    return outlineIcon(
      [
        outlinePath('M8 1.5L14 4.75V11.25L8 14.5L2 11.25V4.75L8 1.5Z', { strokeLinejoin: 'round' }),
        outlinePath('M8 5.2V10.8'),
        outlinePath('M5.2 8H10.8'),
      ],
      14,
    );
  }
  if (toolName === 'fofa_icon') {
    return outlineIcon(
      [
        outlinePath('M2.5 4.5C2.5 3.39543 3.39543 2.5 4.5 2.5H11.5C12.6046 2.5 13.5 3.39543 13.5 4.5V11.5C13.5 12.6046 12.6046 13.5 11.5 13.5H4.5C3.39543 13.5 2.5 12.6046 2.5 11.5V4.5Z'),
        outlinePath('M6 5.5V10.5M10 5.5V10.5M5 7H11M5 9H11'),
      ],
      14,
    );
  }
  // fofa_status (globe)
  return outlineIcon(
    [
      outlinePath(
        'M7.99986 14.0887C11.3626 14.0887 14.0886 11.3627 14.0886 7.99998C14.0886 4.63727 11.3626 1.91125 7.99986 1.91125C4.63715 1.91125 1.91113 4.63727 1.91113 7.99998C1.91113 11.3627 4.63715 14.0887 7.99986 14.0887Z',
      ),
      outlinePath('M2.34619 8H13.6538', { strokeLinecap: 'square' }),
      outlinePath('M7.99976 14.0889C9.23509 14.0889 10.1743 11.3629 10.1743 8.00006C10.1743 4.63739 9.23509 1.91138 7.99976 1.91138'),
      outlinePath('M7.99973 14.0889C6.76445 14.0889 5.8252 11.3629 5.8252 8.00006C5.8252 4.63739 6.76445 1.91138 7.99973 1.91138'),
    ],
    14,
  );
}
