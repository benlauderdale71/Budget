export type VaultEnvelope = { format: 1; owner: string; space: string; iv: string; ciphertext: string };
export type LedgerEnvelope = Omit<VaultEnvelope,"format"> & { format:2; compression?:"gzip" };
const codec = new TextEncoder();
function encode(bytes: Uint8Array) {
  let raw = "";
  for (let index = 0; index < bytes.length; index += 8192) raw += String.fromCharCode(...bytes.subarray(index,index+8192));
  return btoa(raw).replaceAll("+","-").replaceAll("/","_").replace(/=+$/,"");
}
function decode(value: string): Uint8Array<ArrayBuffer> {
  return Uint8Array.from(atob(value.replaceAll("-","+").replaceAll("_","/")), (char)=>char.charCodeAt(0));
}
const associated = (owner: string, space: string) => codec.encode(JSON.stringify(["budget-vault",1,owner,space]));
export function createVaultKey() {
  return encode(crypto.getRandomValues(new Uint8Array(32)));
}
async function key(value: string) {
  const token = value.trim();
  if (!/^[\w-]{43}$/.test(token)) throw new Error("Use the 43-character recovery key from the original vault.");
  const bytes = decode(token);
  if (bytes.length !== 32 || encode(bytes) !== token) throw new Error("The vault recovery key is invalid.");
  return crypto.subtle.importKey("raw",bytes,"AES-GCM",false,["encrypt","decrypt"]);
}
export async function sealVault(owner: string, space: string, text: string, recovery: string): Promise<VaultEnvelope> {
  const iv = crypto.getRandomValues(new Uint8Array(12)), plain = codec.encode(text);
  if (plain.length > 600000) throw new Error("Keep the vault below 600 KB.");
  const ciphertext = await crypto.subtle.encrypt({ name:"AES-GCM",iv,additionalData:associated(owner,space) },await key(recovery),plain);
  return {format:1,owner,space,iv:encode(iv),ciphertext:encode(new Uint8Array(ciphertext))};
}
export async function openVault(envelope: VaultEnvelope, owner: string, space: string, recovery: string) {
  if (envelope.format !== 1 || envelope.owner !== owner || envelope.space !== space) throw new Error("This file does not belong to this user and budget space.");
  try {
    const plain = await crypto.subtle.decrypt({name:"AES-GCM",iv:decode(envelope.iv),additionalData:associated(owner,space)},
      await key(recovery),decode(envelope.ciphertext));
    return new TextDecoder("utf-8",{fatal:true}).decode(plain);
  } catch { throw new Error("Could not unlock the vault. Check its recovery key and encrypted file."); }
}

const ledgerContext=(owner:string,space:string,compression?:LedgerEnvelope["compression"])=>
  codec.encode(JSON.stringify(compression?["budget-ledger",2,owner,space,compression]:["budget-ledger",2,owner,space]));
const maxLedgerBytes=600_000;
const maxLedgerJsonBytes=16_000_000;

async function ledgerBytes(stream:ReadableStream<Uint8Array>,max:number) {
  const reader=stream.getReader(),chunks:Uint8Array[]=[];
  let size=0;
  try {
    while(true) {
      const chunk=await reader.read();
      if(chunk.done) break;
      size+=chunk.value.length;
      if(size>max) {
        await reader.cancel();
        throw new Error("This ledger exceeds its encrypted sync size limit.");
      }
      chunks.push(chunk.value);
    }
  } finally {reader.releaseLock();}
  const merged=new Uint8Array(size);
  let offset=0;
  for(const chunk of chunks) {merged.set(chunk,offset);offset+=chunk.length;}
  return merged;
}

export async function sealLedger(owner:string,space:string,source:unknown,recovery:string,large=false):Promise<LedgerEnvelope> {
  let plain=codec.encode(JSON.stringify(source));
  let compression: LedgerEnvelope["compression"];
  if(plain.length>maxLedgerBytes) {
    if(!large) throw new Error("This ledger copy exceeds the 600 KB sync limit.");
    if(plain.length>maxLedgerJsonBytes) throw new Error("This budget exceeds the 16 MB uncompressed migration limit.");
    plain=await ledgerBytes(new Blob([plain]).stream().pipeThrough(new CompressionStream("gzip")),maxLedgerBytes);
    compression="gzip";
  }
  const iv=crypto.getRandomValues(new Uint8Array(12));
  const ciphertext=await crypto.subtle.encrypt({name:"AES-GCM",iv,additionalData:ledgerContext(owner,space,compression)},await key(recovery),plain);
  return {format:2,owner,space,iv:encode(iv),ciphertext:encode(new Uint8Array(ciphertext)),...(compression?{compression}:{})};
}

export async function openLedger(envelope:LedgerEnvelope,owner:string,space:string,recovery:string):Promise<unknown> {
  if(envelope.format!==2||envelope.owner!==owner||envelope.space!==space) throw new Error("This copy belongs to a different ledger.");
  try {
    if(envelope.compression!==undefined&&envelope.compression!=="gzip") throw new Error("Unknown ledger compression.");
    const plain=await crypto.subtle.decrypt({name:"AES-GCM",iv:decode(envelope.iv),additionalData:ledgerContext(owner,space,envelope.compression)},
      await key(recovery),decode(envelope.ciphertext));
    const decoded=envelope.compression?
      await ledgerBytes(new Blob([plain]).stream().pipeThrough(new DecompressionStream("gzip")),maxLedgerJsonBytes):plain;
    return JSON.parse(new TextDecoder("utf-8",{fatal:true}).decode(decoded));
  } catch {throw new Error("Could not unlock the ledger copy. Check its separate recovery key.");}
}

export async function readLedgerBackup(file:Blob):Promise<LedgerEnvelope> {
  if(file.size<100||file.size>805_000) throw new Error("Choose an encrypted Budget HQ Pro ledger backup of the expected size.");
  let value:unknown;
  try { value=JSON.parse(await file.text()); }
  catch { throw new Error("The encrypted ledger backup is invalid."); }
  if(!value||typeof value!=="object") throw new Error("The encrypted ledger backup is invalid.");
  const envelope=value as Partial<LedgerEnvelope>;
  if(envelope.format!==2||typeof envelope.owner!=="string"||typeof envelope.space!=="string"||
    typeof envelope.iv!=="string"||!/^[-\w]{16}$/.test(envelope.iv)||
    typeof envelope.ciphertext!=="string"||!/^[-\w]{22,800022}$/.test(envelope.ciphertext)||
    (envelope.compression!==undefined&&envelope.compression!=="gzip")) {
    throw new Error("The encrypted ledger backup is invalid.");
  }
  return {format:2,owner:envelope.owner,space:envelope.space,iv:envelope.iv,ciphertext:envelope.ciphertext,
    ...(envelope.compression?{compression:envelope.compression}:{})};
}

export const backupMaxBytes = 150_000_000;
const backupHeader = codec.encode("BHQBACKUP1");
const textBackupPrefix="BHQBACKUP-TEXT-1\n";

export async function sealBackup(backup: unknown, recovery: string) {
  const plain=codec.encode(JSON.stringify(backup));
  if(plain.length>backupMaxBytes) throw new Error("The backup exceeds the 150 MB encrypted download limit.");
  const iv=crypto.getRandomValues(new Uint8Array(12));
  const ciphertext=await crypto.subtle.encrypt({name:"AES-GCM",iv,additionalData:backupHeader},await key(recovery),plain);
  return new Blob([backupHeader,iv,ciphertext],{type:"application/octet-stream"});
}

export async function openBackup(file: Blob, recovery: string): Promise<unknown> {
  const prefix=backupHeader.length+12;
  if(file.size<prefix+16 || file.size>prefix+16+backupMaxBytes) throw new Error("The encrypted backup file is the wrong size.");
  const textHeader=await file.slice(0,textBackupPrefix.length).text();
  let bytes=new Uint8Array(await file.arrayBuffer());
  if(textHeader===textBackupPrefix) {
    if(file.size>150_000) throw new Error("The device backup file is the wrong size.");
    try {bytes=decode(new TextDecoder().decode(bytes).slice(textBackupPrefix.length));}
    catch {throw new Error("The encrypted backup file is damaged.");}
  }
  if(!backupHeader.every((byte,index)=>bytes[index]===byte)) throw new Error("Choose a Budget HQ Pro encrypted backup file.");
  try {
    const plain=await crypto.subtle.decrypt({name:"AES-GCM",iv:bytes.subarray(backupHeader.length,prefix),additionalData:backupHeader},
      await key(recovery),bytes.subarray(prefix));
    return JSON.parse(new TextDecoder("utf-8",{fatal:true}).decode(plain)) as unknown;
  } catch {throw new Error("Could not unlock this backup. Check its recovery key and file.");}
}

export async function backupForDevice(backup:Blob) {
  if(backup.size>110_000) throw new Error("This backup is too large for the in-app file picker. Download it from Budget HQ Pro in a browser.");
  return textBackupPrefix+encode(new Uint8Array(await backup.arrayBuffer()));
}
