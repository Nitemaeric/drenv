export class NotInstalled extends Error {
  version: string;

  constructor(version: string) {
    super(`drenv: version '${version}' not installed`);
    this.name = "NotInstalled";
    this.version = version;
  }
}
