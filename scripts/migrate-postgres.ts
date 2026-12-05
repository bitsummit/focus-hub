import {openDatabase} from '../server/db.ts';
try{const db=await openDatabase(undefined,{migrate:true});await db.close();console.log('Migraciones PostgreSQL verificadas y aplicadas.');}
catch(error){
 if((error as {code?:string}).code==='FA004')
  console.error('Better Auth requiere corregir el formato de uno o más correos existentes antes de migrar. No se modificaron las cuentas.');
 else console.error('No se pudieron aplicar las migraciones PostgreSQL. Revisa destino, permisos y compatibilidad; no se ha creado una base de reemplazo.');
 process.exitCode=1;
}
