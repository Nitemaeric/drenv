import { greaterThan, parse } from "@std/semver";

import config from "../deno.json" with { type: "json" };
import { drenvBinPath } from "../constants.ts";
import { installBinary } from "../utils/install-binary.ts";

type Asset = {
  url: string;
  id: number;
  node_id: string;
  name: string;
  label: string | null;
  uploader: unknown;
  content_type: string;
  state?: string;
  size: number;
  download_count: number;
  created_at: string;
  updated_at: string;
  browser_download_url: string;
};

const escapeRegExp = (value: string) =>
  value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

// Boundary, not a prefix: `x86_64-unknown-linux-gnu` must not match `gnueabihf`.
const targetPattern = (target: string) =>
  new RegExp(`(?<!\\w)${escapeRegExp(target)}(?!\\w)`);

// A starter asset can be listed before the uploaded file. Missing state still counts.
const assetReady = (asset: Asset) =>
  asset.state === undefined || asset.state === "uploaded";

export default async function selfUpdate() {
  console.log(`Current version is ${config.version}`);
  console.log("Checking for updates...");

  const dataResponse = await fetch(
    "https://api.github.com/repos/nitemaeric/drenv/releases/latest",
  );
  if (!dataResponse.ok) {
    throw new Error(
      `drenv: failed to read the latest release (status ${dataResponse.status})`,
    );
  }
  const data = await dataResponse.json();
  if (typeof data.tag_name !== "string") {
    throw new Error("drenv: latest release response is missing tag_name");
  }

  const localVersion = parse(config.version);
  const remoteVersion = parse(data.tag_name.slice(1));

  if (greaterThan(remoteVersion, localVersion)) {
    console.log(`New version found: ${data.tag_name}`);

    const matchesTarget = targetPattern(Deno.build.target);
    const targetAsset = data.assets.find((asset: Asset) =>
      assetReady(asset) && matchesTarget.test(asset.name)
    );

    if (targetAsset) {
      console.log(`Downloading new version...`);

      const downloadResponse = await fetch(targetAsset.browser_download_url);

      if (!downloadResponse.ok || !downloadResponse.body) {
        throw new Error(
          `drenv: failed to download the update (status ${downloadResponse.status})`,
        );
      }

      await installBinary(downloadResponse.body, drenvBinPath);

      console.log(`Upgraded to ${data.tag_name}`);
    } else {
      console.log("No asset found for your platform");
    }
  } else {
    console.log("Already up-to-date");
  }
}
