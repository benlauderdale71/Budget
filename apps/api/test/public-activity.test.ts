import {expect,it} from "vitest";
import {readAddressActivity} from "../src/wallet-balances.js";
const address="1BoatSLRHtKNngkdXEeobR76b53LETtpyT";
const wallet={chain:"bitcoin" as const,address};
it("paginates confirmed address changes, subtracting spent outputs exactly once",async()=>{
  const rows=Array.from({length:25},(_,i)=>({txid:String(i).padStart(64,"0"),status:{confirmed:true,block_time:123456,block_height:123},
    vin:[{is_coinbase:false,prevout:{scriptpubkey_address:address,value:110}}],vout:[{scriptpubkey_address:address,value:10},{value:95}]}));
  const page=await readAddressActivity(wallet,undefined,async()=>Response.json(rows));
  expect(page.items[0].delta).toBe("-100");
  expect(page.next).toBe(rows[24].txid);
  await expect(readAddressActivity(wallet,page.next!,async()=>Response.json(rows))).rejects.toThrow(/verify/);
  rows[0].status.confirmed=false;
  await expect(readAddressActivity(wallet,undefined,async()=>Response.json(rows))).rejects.toThrow(/verify/);
});
it("requires finalized Solana signatures and distinguishes failed instructions",async()=>{
  const sol={chain:"solana" as const,address:"1".repeat(32)};
  const tx={signature:"A".repeat(87),slot:1,blockTime:null,confirmationStatus:"finalized",err:{InstructionError:[]}};
  const page=await readAddressActivity(sol,undefined,async(_,options)=>{
    expect(JSON.parse(String(options?.body)).params[1]).toEqual({limit:25,commitment:"finalized"});
    return Response.json({jsonrpc:"2.0",id:1,result:[tx]});
  });
  expect(page.items[0].status).toBe("Failed");
  await expect(readAddressActivity(sol,"/bad")).rejects.toThrow(/Invalid/);
});
