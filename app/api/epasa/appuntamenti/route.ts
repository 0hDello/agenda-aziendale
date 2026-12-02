import { NextResponse } from 'next/server';
import { query } from '@/lib/postgres';
import { format } from 'date-fns';
import { broadcastEpasaUpdate } from '@/lib/sse';
import { logActivity } from '@/lib/log';

export async function GET(request: Request) {
  try {
    const { searchParams } = new URL(request.url);
    const from = searchParams.get('from');
    const to = searchParams.get('to');
    const q = searchParams.get('q')?.trim();

    let sql = 'SELECT * FROM epasa_appuntamenti';
    const params: any[] = [];

    if (q) {
      sql += ` WHERE UPPER(TRIM(cliente)) <> 'UFF CHIUSO' AND (
        cliente ILIKE $1 OR COALESCE(note, '') ILIKE $1 OR operatore_id ILIKE $1 OR sede_id ILIKE $1 OR data::text ILIKE $1
      ) ORDER BY data DESC, ora ASC LIMIT 50`;
      params.push(`%${q}%`);
    } else if (from && to) {
      sql += ' WHERE data >= $1 AND data <= $2 ORDER BY data ASC';
      params.push(from, to);
    } else {
      sql += ' ORDER BY data ASC';
    }

    const result = await query(sql, params);

    if (result.rows) {
      const normalized = result.rows.map(apt => ({
        ...apt,
        data: apt.data instanceof Date ? format(apt.data, 'yyyy-MM-dd') : apt.data.split('T')[0],
        ora: typeof apt.ora === 'string' ? apt.ora.substring(0, 5) : apt.ora,
      }));
      return NextResponse.json(normalized);
    }

    return NextResponse.json([]);
  } catch (error) {
    console.error('Errore caricamento appuntamenti EPASA:', error);
    return NextResponse.json({ error: 'Errore caricamento appuntamenti' }, { status: 500 });
  }
}

export async function POST(request: Request) {
  try {
    const body = await request.json();
    const { sede_id, operatore_id, data, ora, cliente, mese, note } = body;

    if (!sede_id || !operatore_id || !data || !ora || !cliente) {
      return NextResponse.json(
        { error: 'Campi obbligatori mancanti' },
        { status: 400 }
      );
    }

    const result = await query(
      `INSERT INTO epasa_appuntamenti 
       (sede_id, operatore_id, data, ora, cliente, mese, note, created_at, updated_at) 
       VALUES ($1, $2, $3, $4, $5, $6, $7, NOW(), NOW())
       RETURNING *`,
      [sede_id, operatore_id, data, ora, cliente, mese || null, note || null]
    );

    if (result.rows && result.rows[0]) {
      const normalized = {
        ...result.rows[0],
        data: result.rows[0].data instanceof Date 
          ? format(result.rows[0].data, 'yyyy-MM-dd') 
          : result.rows[0].data.split('T')[0],
        ora: typeof result.rows[0].ora === 'string' 
          ? result.rows[0].ora.substring(0, 5) 
          : result.rows[0].ora,
      };

      broadcastEpasaUpdate('update', { action: 'create' });

      if (cliente.trim().toUpperCase() !== 'UFF CHIUSO') {
        logActivity({
          source: 'EPASA',
          action: 'CREATE',
          descrizione: `Aggiunto appuntamento: ${cliente} — ${sede_id.toUpperCase()} / ${operatore_id} — ${data} ${ora}`,
          dettagli: normalized,
        }).catch(() => {});
      }

      return NextResponse.json(normalized);
    }

    return NextResponse.json({ error: 'Errore creazione' }, { status: 500 });
  } catch (error) {
    console.error('Errore creazione appuntamento EPASA:', error);
    return NextResponse.json({ error: 'Errore creazione appuntamento' }, { status: 500 });
  }
}
