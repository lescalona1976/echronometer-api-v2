// Llamadas, comparación y mediana para la comparación con el API 1. Copiado de api_eauction_v2/scripts/compare-v1/lib.mjs.
export const V1='http://127.0.0.1:4901', V2='http://127.0.0.1:4902';
export async function call(base,path,{method='POST',body,token,query}={}){
  const url=new URL(base+path);if(query)for(const[k,v]of Object.entries(query))url.searchParams.set(k,v);
  const headers={'content-type':'application/json'};if(token)headers.authorization='Bearer '+token;
  const t=performance.now();const r=await fetch(url,{method,headers,body:body?JSON.stringify(body):undefined});const text=await r.text();const ms=performance.now()-t;
  let json;try{json=JSON.parse(text)}catch{json=text}
  return{status:r.status,json,ms,bytes:text.length};
}
const norm=v=>{if(v===undefined||v===null||v==='')return null;if(typeof v==='boolean')return v?1:0;if(typeof v==='string'&&v.trim()!==''&&!isNaN(+v)&&!/^0\d/.test(v))return +v;return v};
export function same(a,b,tol=0){const x=norm(a),y=norm(b);if(typeof x==='number'&&typeof y==='number')return Math.abs(x-y)<=tol;if(typeof x==='object'&&x!==null||typeof y==='object'&&y!==null)return JSON.stringify(x)===JSON.stringify(y);return x===y}
export const median=a=>{const s=[...a].sort((p,q)=>p-q);return s[Math.floor(s.length/2)]};
export function diffRows(a,b,key){const out={rows:0,campos:0,dif:0,soloV1:new Set(),soloV2:new Set(),ejemplos:{},porCampo:{}};const mb=new Map(b.map(r=>[String(r[key]),r]));
 out.faltanEnV2=0;for(const ra of a){const rb=mb.get(String(ra[key]));if(!rb){out.faltanEnV2++;continue}out.rows++;
  for(const k of Object.keys(ra)){if(!(k in rb)){out.soloV1.add(k);continue}out.campos++;if(!same(ra[k],rb[k])){out.dif++;out.porCampo[k]=(out.porCampo[k]||0)+1;out.ejemplos[k]??=[ra[k],rb[k]]}}
  for(const k of Object.keys(rb))if(!(k in ra))out.soloV2.add(k)}
 out.sobranEnV2=b.length-out.rows;out.soloV1=[...out.soloV1];out.soloV2=[...out.soloV2];return out}
