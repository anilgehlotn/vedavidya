// fontkit ships without types; the report PDF only checks which letters a font has.
declare module "fontkit" {
  export function openSync(path: string): unknown;
}
