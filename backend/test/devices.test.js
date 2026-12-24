import { test, mock } from "node:test";
import assert from "node:assert/strict";
import { listDevices } from "../src/ringClient.js";

test("only the camera modules of a multi-camera device count as views", async () => {
  const items = [
    { component_id: "0", component_type: "lens", component_name: "View 1" },
    { component_id: "7", component_type: "speaker", component_name: "Speaker" },
    { component_id: "1", component_type: "lens", component_name: "View 2" },
  ];
  const device = { id: "elite", relationships: { capabilities: { data: { type: "device-capabilities", id: "c" } } } };
  const respond = (components) =>
    Response.json({ data: [device], included: [{ type: "device-capabilities", id: "c", attributes: { components: { items: components } } }] });
  const fetchMock = mock.method(globalThis, "fetch", async () => respond(items));
  try {
    const [elite] = await listDevices({ accessToken: "x", hardwareId: "y" });
    assert.deepEqual(elite.components, [{ componentId: "0", name: "View 1" }, { componentId: "1", name: "View 2" }]);
    fetchMock.mock.mockImplementation(async () => respond(items.slice(0, 2)));
    assert.equal((await listDevices({ accessToken: "x", hardwareId: "y" }))[0].isMultiCamera, false);
  } finally {
    fetchMock.mock.restore();
  }
});
