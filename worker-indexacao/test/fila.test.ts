import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { carregarSites } from '@chatbot/comum';
import { criarCfFalso } from './fakes.js';
import type { Site } from '@chatbot/comum/tipos';
import { urlExcluida, adiar, carregarEstado, concluir, deveIgnorar, ehPdf, enfileirar, normalizarUrl, proximos, type EstadoRastreio, type NovoItem } from '../src/fila.js';

const AGORA = '2026-11-12T12:00:00.000Z';
const antes = (horas: number) => new Date(Date.parse(AGORA) - horas * 3600_000).toISOString();
const item = (url: string, extra: Partial<NovoItem> = {}): NovoItem => ({
  url, site: 'coperse', profundidade: 1, origem: null, prioridade: 0, titulo: null, processo: null, ano: null, data: null, ...extra,
});
const estadoVazio = (): EstadoRastreio => ({ paginas: new Map(), naFila: new Set(), listas: new Set() });
const u = (s: string | number) => `https://coperse.furg.br/${s}`;

describe('normalizarUrl', () => {
  it('canoniza host, fragmento e %xx', () => {
    expect(normalizarUrl('https://Coperse.furg.br/a/Homologa%c3%a7%c3%a3o.pdf#x')).toBe(normalizarUrl('https://coperse.furg.br/a/Homologação.pdf'));
  });
  it('não codifica de novo escapes existentes e põe o hex em maiúsculas', () => {
    expect(normalizarUrl('https://coperse.furg.br/a%2Cb')).toBe('https://coperse.furg.br/a%2Cb');
    expect(normalizarUrl('https://coperse.furg.br/a%c3%a7')).toBe('https://coperse.furg.br/a%C3%A7');
    expect(normalizarUrl('https://coperse.furg.br/Homologação')).toBe('https://coperse.furg.br/Homologa%C3%A7%C3%A3o');
    expect(normalizarUrl('https://vestibular.furg.br/api/documentos/publico?arquivo=a%2Fb.pdf')).toBe('https://vestibular.furg.br/api/documentos/publico?arquivo=a%2Fb.pdf');
  });
  it('devolve null para inválidas', () => {
    expect(normalizarUrl('não é url')).toBeNull();
    expect(normalizarUrl('/relativa')).toBeNull();
    expect(normalizarUrl('mailto:a@b.c')).toBeNull();
  });
});

describe('deveIgnorar / ehPdf', () => {
  it('ignora feed, paginação e estáticos', () => {
    expect(deveIgnorar('https://coperse.furg.br/index.php?format=feed&type=rss')).toBe(true);
    expect(deveIgnorar('https://coperse.furg.br/noticias?start=20')).toBe(true);
    expect(deveIgnorar('https://vestibular.furg.br/_next/static/x.js')).toBe(true);
    expect(deveIgnorar('https://coperse.furg.br/processos-seletivos/quilombolas')).toBe(false);
  });
  it('reconhece PDF', () => {
    expect(ehPdf('https://coperse.furg.br/docs/A.PDF')).toBe(true);
    expect(ehPdf('https://vestibular.furg.br/api/documentos/publico?arquivo=x')).toBe(true);
    expect(ehPdf('https://coperse.furg.br/a')).toBe(false);
  });
});

describe('enfileirar: http', () => {
  it('sobe http:// para https:// e não duplica com a versão https', async () => {
    const f = criarCfFalso();
    const estado = estadoVazio();
    const n = await enfileirar(f.cf, estado, [item('http://coperse.furg.br/a'), item('https://coperse.furg.br/a')], { agora: AGORA });
    expect(n).toBe(1);
    expect([...estado.naFila]).toEqual(['https://coperse.furg.br/a']);
    expect((await proximos(f.cf, 10, AGORA)).map((i) => i.url)).toEqual(['https://coperse.furg.br/a']);
  });
});

describe('enfileirar', () => {
  // O fake não divide em lotes: prova só que não há consulta por item e que as 150 linhas chegam juntas a
  // inserirLinhas. O cliente real (cloudflare.ts) divide em INSERTs de no máximo 100 parâmetros.
  it('filtra em memória, sem consulta d1 por item, e passa as 150 linhas novas a inserirLinhas', async () => {
    const { cf, fila } = criarCfFalso();
    let consultas = 0;
    const insercoes: number[] = [];
    const cfContado = {
      ...cf,
      d1: (...a: Parameters<typeof cf.d1>) => (consultas++, cf.d1(...a)),
      inserirLinhas: (...a: Parameters<typeof cf.inserirLinhas>) => (insercoes.push(a[2].length), cf.inserirLinhas(...a)),
    };
    const estado = estadoVazio();
    for (let i = 0; i < 100; i++) estado.naFila.add(u(i));
    for (let i = 100; i < 150; i++) estado.paginas.set(u(i), { dataVista: antes(2), status: 'ok', tipo: 'html' });
    // 100 já na fila + 50 vistos há 2 h + 150 novos
    const todos = Array.from({ length: 300 }, (_, i) => item(u(i)));
    const n = await enfileirar(cfContado, estado, todos, { agora: AGORA });
    expect(n).toBe(150);
    expect(consultas).toBe(0);
    expect(insercoes).toEqual([150]);
    expect(fila.size).toBe(150);
    expect(estado.naFila.size).toBe(250);
  });

  it('janelas de revisita', async () => {
    const { cf, fila } = criarCfFalso();
    const estado = estadoVazio();
    estado.paginas.set(u('h21'), { dataVista: antes(21), status: 'ok', tipo: 'html' });
    estado.paginas.set(u('h19'), { dataVista: antes(19), status: 'ok', tipo: 'html' });
    estado.paginas.set(u('a.pdf'), { dataVista: antes(10 * 24), status: 'ok', tipo: 'pdf' });
    estado.paginas.set(u('b.pdf'), { dataVista: antes(31 * 24), status: 'ok', tipo: 'pdf' });
    estado.paginas.set(u('erro'), { dataVista: antes(1), status: 'erro', tipo: 'html' });
    estado.paginas.set(u('vazia'), { dataVista: antes(1), status: 'vazia', tipo: 'html' });
    estado.paginas.set(u('forcada'), { dataVista: antes(1), status: 'ok', tipo: 'html' });
    const comuns = ['h21', 'h19', 'a.pdf', 'b.pdf', 'erro', 'vazia'].map((s) => item(u(s)));
    const n1 = await enfileirar(cf, estado, comuns, { agora: AGORA });
    expect(n1).toBe(3);
    expect([...fila.keys()].sort()).toEqual([u('b.pdf'), u('erro'), u('h21')].sort());
    await enfileirar(cf, estado, [item(u('forcada'))], { agora: AGORA, forcar: true });
    expect(fila.has(u('forcada'))).toBe(true);
  });

  it('normaliza, descarta inválidas e repetidas no próprio lote', async () => {
    const { cf, fila } = criarCfFalso();
    const estado = estadoVazio();
    const n = await enfileirar(cf, estado, [item('https://Coperse.furg.br/x#a'), item(u('x')), item('lixo')], { agora: AGORA });
    expect(n).toBe(1);
    expect([...fila.keys()]).toEqual([u('x')]);
  });

  it('erro permanente (falhas >= 5) usa a janela de 30 dias; erro com menos falhas sempre volta', async () => {
    const { cf, fila } = criarCfFalso();
    const estado = estadoVazio();
    estado.paginas.set(u('perm-recente'), { dataVista: antes(2), status: 'erro', tipo: 'html', falhas: 5 });
    estado.paginas.set(u('perm-10d'), { dataVista: antes(10 * 24), status: 'erro', tipo: 'html', falhas: 7 });
    estado.paginas.set(u('perm-31d'), { dataVista: antes(31 * 24), status: 'erro', tipo: 'html', falhas: 5 });
    estado.paginas.set(u('transitorio'), { dataVista: antes(1), status: 'erro', tipo: 'html', falhas: 2 });
    const n = await enfileirar(cf, estado, ['perm-recente', 'perm-10d', 'perm-31d', 'transitorio'].map((s) => item(u(s))), { agora: AGORA });
    expect(n).toBe(2);
    expect([...fila.keys()].sort()).toEqual([u('perm-31d'), u('transitorio')].sort());
  });

  it('marca de lista: grava 1, marca item já na fila e reabre PDF visto sem ser lista', async () => {
    const { cf, fila } = criarCfFalso();
    const estado = estadoVazio();
    await enfileirar(cf, estado, [item(u('na-fila.pdf'))], { agora: AGORA });
    expect(fila.get(u('na-fila.pdf'))).toMatchObject({ lista: 0 });
    estado.paginas.set(u('visto.pdf'), { dataVista: antes(24), status: 'ok', tipo: 'pdf' });
    estado.paginas.set(u('ja-lista.pdf'), { dataVista: antes(24), status: 'ok', tipo: 'lista' });
    estado.paginas.set(u('pagina'), { dataVista: antes(2), status: 'ok', tipo: 'html' });
    const n = await enfileirar(cf, estado, ['novo.pdf', 'na-fila.pdf', 'visto.pdf', 'ja-lista.pdf', 'pagina'].map((s) => item(u(s), { lista: true })), { agora: AGORA });
    expect(n).toBe(2);
    expect(fila.get(u('novo.pdf'))).toMatchObject({ lista: 1 });
    expect(fila.get(u('na-fila.pdf'))).toMatchObject({ lista: 1 });
    expect(fila.get(u('visto.pdf'))).toMatchObject({ lista: 1 });
    expect(fila.has(u('ja-lista.pdf'))).toBe(false);
    expect(fila.has(u('pagina'))).toBe(false); // HTML não é reaberto pela marca
    expect((await proximos(cf, 10, AGORA)).find((i) => i.url === u('novo.pdf'))?.lista).toBe(true);
    // marca em memória para todos os que chegaram com lista, novos ou já na fila
    expect([...estado.listas].sort()).toEqual(['novo.pdf', 'na-fila.pdf', 'visto.pdf', 'ja-lista.pdf', 'pagina'].map(u).sort());
  });

  it('página HTML do tipo lista usa a janela de 20 h', async () => {
    const { cf, fila } = criarCfFalso();
    const estado = estadoVazio();
    estado.paginas.set(u('lista'), { dataVista: antes(21), status: 'ok', tipo: 'lista' });
    expect(await enfileirar(cf, estado, [item(u('lista'))], { agora: AGORA })).toBe(1);
    expect(fila.has(u('lista'))).toBe(true);
  });

  it('repetida no lote mantém a maior prioridade e o primeiro título', async () => {
    const { cf, fila } = criarCfFalso();
    const estado = estadoVazio();
    const n = await enfileirar(cf, estado, [item(u('x'), { prioridade: 1 }), item(u('x'), { prioridade: 4, titulo: 'T' }), item(u('x'), { prioridade: 2, titulo: 'U' })], { agora: AGORA });
    expect(n).toBe(1);
    expect(fila.get(u('x'))).toMatchObject({ prioridade: 4, titulo: 'T' });
  });

  it('forcar eleva a prioridade de item já na fila', async () => {
    const { cf, fila } = criarCfFalso();
    const estado = estadoVazio();
    await enfileirar(cf, estado, [item(u('x'), { prioridade: 1 })], { agora: AGORA });
    const n = await enfileirar(cf, estado, [item(u('x'), { prioridade: 5 })], { agora: AGORA, forcar: true });
    expect(n).toBe(0);
    expect(fila.get(u('x'))!.prioridade).toBe(5);
  });
});

describe('carregarEstado', () => {
  it('lê paginas e fila', async () => {
    const { cf, paginas } = criarCfFalso();
    paginas.set('https://a/x', { url: 'https://a/x', data_vista: AGORA, status: 'ok', tipo: 'html', titulo: 'Página X' });
    await enfileirar(cf, estadoVazio(), [item(u('y'))], { agora: AGORA });
    const e = await carregarEstado(cf);
    paginas.set('https://a/e', { url: 'https://a/e', data_vista: AGORA, status: 'erro', tipo: 'pdf', falhas: 5 });
    expect(e.paginas.get('https://a/x')).toEqual({ dataVista: AGORA, status: 'ok', tipo: 'html', falhas: 0, titulo: 'Página X' });
    expect((await carregarEstado(cf)).paginas.get('https://a/e')).toEqual({ dataVista: AGORA, status: 'erro', tipo: 'pdf', falhas: 5, titulo: '' });
    expect(e.naFila.has(u('y'))).toBe(true);
  });
});

describe('proximos / concluir / adiar', () => {
  it('ordena por prioridade, profundidade, ordem e respeita proxima_tentativa', async () => {
    const { cf } = criarCfFalso();
    const estado = estadoVazio();
    await enfileirar(cf, estado, [
      item(u('a'), { profundidade: 2 }), item(u('b'), { profundidade: 1 }), item(u('c'), { profundidade: 1 }),
      item(u('d'), { profundidade: 3, prioridade: 9 }), item(u('e'), { profundidade: 1, prioridade: 2 }),
    ], { agora: AGORA });
    const todos = await proximos(cf, 10, AGORA);
    expect(todos.map((i) => i.url)).toEqual([u('d'), u('e'), u('b'), u('c'), u('a')]);
    expect(await proximos(cf, 2, AGORA)).toHaveLength(2);
    await adiar(cf, estado, todos[0]!, AGORA); // d: +2^1 h
    expect((await proximos(cf, 10, AGORA)).map((i) => i.url)).not.toContain(u('d'));
    const depois = await proximos(cf, 10, new Date(Date.parse(AGORA) + 2 * 3600_000).toISOString());
    expect(depois[0]!.url).toBe(u('d'));
    expect(depois[0]!.tentativas).toBe(1);
    await concluir(cf, estado, u('e'));
    expect(estado.naFila.has(u('e'))).toBe(false);
    expect((await proximos(cf, 10, AGORA)).map((i) => i.url)).not.toContain(u('e'));
  });

  it('adiar na 5ª tentativa remove o item', async () => {
    const { cf, fila } = criarCfFalso();
    const estado = estadoVazio();
    await enfileirar(cf, estado, [item(u('z'))], { agora: AGORA });
    let atual = (await proximos(cf, 1, AGORA))[0]!;
    for (let i = 1; i <= 4; i++) {
      await adiar(cf, estado, atual, AGORA);
      expect(fila.has(u('z'))).toBe(true);
      atual = (await proximos(cf, 1, '2027-01-01T00:00:00.000Z'))[0]!;
      expect(atual.tentativas).toBe(i);
    }
    await adiar(cf, estado, atual, AGORA);
    expect(fila.has(u('z'))).toBe(false);
    expect(estado.naFila.has(u('z'))).toBe(false);
  });
});

describe('urlExcluida', () => {
  const coperse: Site = {
    id: 'coperse', nome: 'C', base: 'https://coperse.furg.br', paginas_chave: [], profundidade: 1, dominios_permitidos: ['coperse.furg.br'],
    excluir: ['/anos-anteriores/', '/images/Editais/20(0\\d|1\\d|2[0-4])/'],
  };
  it('exclui edições antigas e mantém as atuais', () => {
    expect(urlExcluida('https://coperse.furg.br/anos-anteriores/indigenas/ps-2019-indigenas', coperse)).toBe(true);
    expect(urlExcluida('https://coperse.furg.br/images/Editais/2024/indigenas/x.pdf', coperse)).toBe(true);
    expect(urlExcluida('https://coperse.furg.br/images/2026/Vestibular-2026/Cronograma_retificado.pdf', coperse)).toBe(false);
    expect(urlExcluida('https://coperse.furg.br/images/Editais/2025/x.pdf', coperse)).toBe(false);
  });
  it('exclui os cadernos de prova do Vestibular e mantém gabarito, cronograma e edital (config real)', () => {
    const real = carregarSites(JSON.parse(readFileSync(new URL('../../config/sites.json', import.meta.url), 'utf8'))).find((s) => s.id === 'coperse')!;
    expect(urlExcluida('https://coperse.furg.br/images/2026/Vestibular-2026/10_historia.pdf', real)).toBe(true);
    expect(urlExcluida('https://coperse.furg.br/images//2026/Vestibular-2026/02_espanhol.pdf', real)).toBe(true);
    expect(urlExcluida('https://coperse.furg.br/images/2026/Vestibular-2026/23-11-26-gabarito-oficial-vestibular-furg.pdf', real)).toBe(false);
    expect(urlExcluida('https://coperse.furg.br/images/2026/Vestibular-2026/Cronograma_retificado.pdf', real)).toBe(false);
    expect(urlExcluida('https://coperse.furg.br/images//2026/Vestibular-2026/EDITAL_PROGRAD_18_2026_VESTIBULAR.pdf', real)).toBe(false);
  });
  it('com incluir, só passa o que casa com a lista fechada (portal furg.br)', () => {
    const furg = carregarSites(JSON.parse(readFileSync(new URL('../../config/sites.json', import.meta.url), 'utf8'))).find((s) => s.id === 'furg')!;
    expect(urlExcluida('https://www.furg.br/graduacao/medicina', furg)).toBe(false);
    expect(urlExcluida('https://www.furg.br/graduacao', furg)).toBe(false);
    expect(urlExcluida('https://www.furg.br/estudantes/assistencia-basica/assistencia-basica-moradia', furg)).toBe(false);
    expect(urlExcluida('https://www.furg.br/arquivos/Noticias/20-01-2026-Calendrio_Universitrio_2026_2027-furg.pdf', furg)).toBe(false);
    expect(urlExcluida('https://www.furg.br/arquivos/COPERSE/00_QUADRO_INFORMATIVO_E_SIMPLIFICADO_DA_DOCUMENTAO.pdf', furg)).toBe(false);
    expect(urlExcluida('https://www.furg.br/arquivos/COPERSE/Declarao_-_PS_Quilombolas.pdf', furg)).toBe(true);
    expect(urlExcluida('https://www.furg.br/noticias/noticias-institucional/x', furg)).toBe(true);
    expect(urlExcluida('https://www.furg.br/arquivos/catalogo/Guia_de_Cursos_2023_compressed.pdf', furg)).toBe(true);
    expect(urlExcluida('https://www.furg.br/graduacao?start=20', furg)).toBe(true);
  });
  it('sem excluir nada é excluído', () => {
    expect(urlExcluida('https://coperse.furg.br/anos-anteriores/x', { ...coperse, excluir: undefined })).toBe(false);
  });
});

describe('PDF com título do nome do arquivo', () => {
  const pdf = 'https://coperse.furg.br/images/2026/Vestibular-2026/transgeneros/Atendimento_especializado_-_PS_Transgneros_2027.pdf';
  const estadoCom = (titulo: string): EstadoRastreio => ({
    paginas: new Map([[pdf, { dataVista: antes(2), status: 'ok', tipo: 'lista', titulo }]]),
    naFila: new Set(),
    listas: new Set(),
  });

  it('volta à fila quando um link traz título descritivo (o resumo da lista fica achável)', async () => {
    const { cf } = criarCfFalso();
    const n = await enfileirar(cf, estadoCom('Atendimento especializado PS Transgneros 2027'), [
      item(pdf, { titulo: 'Resultado preliminar da solicitação de atendimento especializado' }),
    ], { agora: AGORA });
    expect(n).toBe(1);
  });

  it('não volta se o título já é descritivo, se o link é genérico ou sem título', async () => {
    const { cf } = criarCfFalso();
    expect(await enfileirar(cf, estadoCom('Resultado preliminar da solicitação de atendimento especializado'), [item(pdf, { titulo: 'Outro título qualquer' })], { agora: AGORA })).toBe(0);
    expect(await enfileirar(cf, estadoCom('Atendimento especializado PS Transgêneros 2027'), [item(pdf, { titulo: 'Clique aqui' })], { agora: AGORA })).toBe(0);
    expect(await enfileirar(cf, estadoCom('Atendimento especializado PS Transgêneros 2027'), [item(pdf, { titulo: null })], { agora: AGORA })).toBe(0);
  });

  it('título do arquivo já com acentos devolvidos ainda é trocado pelo título descritivo do link', async () => {
    const { cf } = criarCfFalso();
    expect(await enfileirar(cf, estadoCom('Atendimento especializado PS Transgêneros 2027'), [
      item(pdf, { titulo: 'Resultado preliminar da solicitação de atendimento especializado' }),
    ], { agora: AGORA })).toBe(1);
  });

  it('título gravado sem os acentos ("Transgneros") volta à fila mesmo com link genérico', async () => {
    const { cf } = criarCfFalso();
    expect(await enfileirar(cf, estadoCom('Atendimento especializado PS Transgneros 2027'), [item(pdf, { titulo: 'Clique aqui' })], { agora: AGORA })).toBe(1);
  });
});
