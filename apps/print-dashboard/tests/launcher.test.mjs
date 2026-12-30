import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

test("launcher icons have their declared dimensions and separate opaque maskable artwork", () => {
  const root = new URL("../", import.meta.url);
  const html = readFileSync(new URL("index.html", root), "utf8");
  assert.match(html, /<link\b[^>]*rel="manifest"[^>]*href="\/manifest\.webmanifest"/);
  assert.doesNotMatch(html, /<link\b[^>]*rel="icon"[^>]*href="data:/);
  const { icons } = JSON.parse(readFileSync(new URL("manifest.webmanifest", root), "utf8"));
  for (const size of [192, 512]) {
    const files = new Set();
    for (const purpose of ["any", "maskable"]) {
      const sizes = `${size}x${size}`;
      const icon = icons.find((entry) => entry.purpose === purpose && entry.sizes === sizes);
      assert.ok(icon, `${purpose} ${sizes}`);
      const png = readFileSync(new URL(icon.src.slice(1), root));
      assert.equal(icon.type, "image/png");
      assert.equal(png.toString("ascii", 1, 4), "PNG");
      assert.equal(png.readUInt32BE(16), size, icon.src);
      assert.equal(png.readUInt32BE(20), size, icon.src);
      // PNG IHDR colour type 2 is RGB. A tRNS chunk could still key out a colour.
      assert.equal(png[25], 2, icon.src);
      assert.ok(!png.subarray(0, png.indexOf("IDAT")).includes("tRNS"), icon.src);
      files.add(icon.src);
    }
    assert.equal(files.size, 2);
  }
});
