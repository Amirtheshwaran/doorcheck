// Copyright (c) 2026 Amazon
// SPDX-License-Identifier: MIT-0

/** Ring doesn't always say if a device is online. */
export const onlineLabel = ({ online }) => (online === true ? "Online" : online === false ? "Offline" : "Status unknown");
export const dotClass = ({ online }) => `dot ${online === true ? "on" : "off"}`;

// Order devices so Elite 360 (multi-lens) cameras are listed first, keeping
// each camera's lenses grouped together, with single-lens devices after. Uses
// a stable sort so the API's original ordering is preserved within each group.
export function orderDevices(devices) {
  return [...devices].sort(
    (a, b) => (b.isMultiCamera ? 1 : 0) - (a.isMultiCamera ? 1 : 0)
  );
}
