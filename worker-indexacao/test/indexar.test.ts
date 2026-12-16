import { describe, it, expect } from 'vitest';
import type { Site, Embedder, Documento } from '@chatbot/comum/tipos';
import { dividirEmTrechos } from '@chatbot/comum/trechos';
import { indexarDocumento, idTrecho, resumoDeLista, registrarErro, removerPagina } from '../src/indexar.js';
import { criarCfFalso } from './fakes.js';

const site: Site = { id: 'coperse', nome: 'COPERSE', base: 'https://coperse.furg.br', paginas_chave: [], profundidade: 1, dominios_permitidos: ['coperse.furg.br'] };
const paragrafos = (n: number, prefixo = 'Parágrafo') =>
  Array.from({ length: n }, (_, i) => `${prefixo} ${i} ${'palavra '.repeat(150)}`).join('\n\n');
const doc: Documento = {
  site, url: 'https://coperse.furg.br/a', tipo: 'html', titulo: 'Título do feed', data: '2026-03-10T12:00:00Z',
  processo: 'geral', ano: 2026, texto: paragrafos(3),
};

function montar(falhas = {}, teto?: { restante: number }) {
  const f = criarCfFalso(falhas);
  let embeds = 0;
  const consumos: number[] = [];
  const embedder: Embedder = {
    async embed(t) {
      embeds++;
      return t.map(() => new Array(768).fill(0.5));
    },
  };
  const deps = {
    cf: f.cf,
    embedder,
    agora: () => '2026-11-12T00:00:00Z',
    ...(teto ? { teto: { restante: () => teto.restante, consumir: (n: number) => { consumos.push(n); } } } : {}),
  };
  return { f, deps, embeds: () => embeds, consumos };
}

describe('indexarDocumento', () => {
  it('indexa documento novo com tipo, processo, ano e metadados do documento', async () => {
    const { f, deps } = montar();
    const d = { ...doc, tipo: 'pdf' as const, processo: 'sisu-2026', ano: 2025 };
    expect(await indexarDocumento(d, deps)).toBe('nova');
    const vetores = f.registro.upserts.flat();
    expect(vetores.length).toBeGreaterThan(0);
    expect(vetores.length).toBe(f.trechos().length);
    expect(f.fts().length).toBe(vetores.length);
    for (const v of vetores) {
      expect(v.id).toMatch(/^[0-9a-f]{40}-\d+$/);
      expect(v.metadata).toMatchObject({ url: d.url, site: 'coperse', data: d.data, processo: 'sisu-2026', ano: 2025 });
    }
    expect(f.paginas.get(d.url)).toMatchObject({ status: 'ok', titulo: 'Título do feed', falhas: 0, tipo: 'pdf', processo: 'sisu-2026', ano: 2025 });
    expect(idTrecho('x', 3)).toMatch(/^[0-9a-f]{40}-3$/);
  });

  it('grava trechos e FTS por inserirLinhas, nunca por INSERT individual via d1', async () => {
    const { f, deps } = montar();
    const sqls: string[] = [];
    const d1 = f.cf.d1;
    f.cf.d1 = async (sql, p) => { sqls.push(sql.replace(/\s+/g, ' ').trim()); return d1(sql, p); };
    await indexarDocumento(doc, deps);
    expect(sqls.some((s) => /^INSERT INTO trechos/i.test(s))).toBe(false);
    expect(f.trechos().length).toBeGreaterThan(0);
  });

  it('tipo lista: resumo vira exatamente um trecho', async () => {
    const { f, deps } = montar();
    const texto = resumoDeLista('Lista dos Convocados', '2026-11-10T12:00:00Z', 'https://c/a.pdf');
    expect(await indexarDocumento({ ...doc, tipo: 'lista', texto }, deps)).toBe('nova');
    expect(f.trechos()).toHaveLength(1);
    expect(f.paginas.get(doc.url)).toMatchObject({ tipo: 'lista' });
  });

  it('lista nunca indexa o texto recebido, só o resumo (sem nomes)', async () => {
    const { f, deps } = montar();
    const entradas: string[] = [];
    const embed = deps.embedder.embed;
    deps.embedder.embed = async (t, tipo) => { entradas.push(...t); return embed(t, tipo); };
    const longo = ('Fulano de Tal, CPF 000.000.000-00. ' + 'palavra '.repeat(300)).repeat(5);
    await indexarDocumento({ ...doc, tipo: 'lista', texto: longo }, deps);
    const resumo = resumoDeLista(doc.titulo, doc.data, doc.url);
    expect(f.trechos().map((t) => t.texto)).toEqual([resumo]);
    expect(JSON.stringify([f.trechos(), f.fts(), entradas])).not.toContain('Fulano');
  });

  it('resumoDeLista com data inválida omite a data, sem NaN', () => {
    const r = resumoDeLista('Lista X', 'lixo', 'https://c/a.pdf');
    expect(r).toBe('Lista X. Disponível em: https://c/a.pdf. Este documento traz uma lista nominal; o assistente não reproduz o conteúdo, consulte o link.');
    expect(r).not.toContain('NaN');
  });

  it('resumoDeLista usa a frase exata e a data dd/mm/aaaa', () => {
    expect(resumoDeLista('Lista dos Convocados', '2026-11-10T12:00:00Z', 'https://c/a.pdf')).toBe(
      'Lista dos Convocados. Documento publicado em 10/11/2026. Disponível em: https://c/a.pdf. Este documento traz uma lista nominal; o assistente não reproduz o conteúdo, consulte o link.',
    );
  });

  it('resumoDeLista com data null (desconhecida) omite a data', () => {
    expect(resumoDeLista('Lista X', null, 'https://c/a.pdf')).toBe(
      'Lista X. Disponível em: https://c/a.pdf. Este documento traz uma lista nominal; o assistente não reproduz o conteúdo, consulte o link.',
    );
  });

  it('lista com data desconhecida: resumo sem data, data_publicacao guarda a herdada e a revisita é igual', async () => {
    const { f, deps } = montar();
    const lista = { ...doc, tipo: 'lista' as const, texto: '', dataDesconhecida: true };
    expect(await indexarDocumento(lista, deps)).toBe('nova');
    expect(f.trechos()[0]!.texto).not.toMatch(/publicado em/);
    expect(f.paginas.get(doc.url)!.data_publicacao).toBe(doc.data);
    // revisita: a data herdada mudou ("agora" de outra execução), o texto não
    const r = await indexarDocumento({ ...lista, data: '2026-12-01T00:00:00Z' }, { ...deps, agora: () => '2026-12-01T00:00:00Z' });
    expect(r).toBe('igual');
  });

  it('mudança de classificação ou título com o mesmo texto reindexa', async () => {
    const { f, deps } = montar();
    await indexarDocumento(doc, deps);
    expect(await indexarDocumento({ ...doc, processo: 'vestibular' }, deps)).toBe('alterada');
    expect(f.registro.upserts.at(-1)![0]!.metadata.processo).toBe('vestibular');
    expect(await indexarDocumento({ ...doc, processo: 'vestibular', ano: 2027 }, deps)).toBe('alterada');
    expect(await indexarDocumento({ ...doc, processo: 'vestibular', ano: 2027, titulo: 'Outro título' }, deps)).toBe('alterada');
    expect(await indexarDocumento({ ...doc, processo: 'vestibular', ano: 2027, titulo: 'Outro título', tipo: 'pdf' }, deps)).toBe('alterada');
    expect(await indexarDocumento({ ...doc, processo: 'vestibular', ano: 2027, titulo: 'Outro título', tipo: 'pdf' }, deps)).toBe('igual');
  });

  it('HTML vira trechos de até 1600 caracteres; PDF continua em até 3200', async () => {
    const texto = paragrafos(8);
    const html = montar();
    await indexarDocumento({ ...doc, texto }, html.deps);
    expect(Math.max(...html.f.trechos().map((t) => String(t.texto).length))).toBeLessThanOrEqual(1600);
    const pdf = montar();
    await indexarDocumento({ ...doc, tipo: 'pdf', texto }, pdf.deps);
    expect(pdf.f.trechos().length).toBeLessThan(html.f.trechos().length);
    expect(Math.max(...pdf.f.trechos().map((t) => String(t.texto).length))).toBeGreaterThan(1600);
  });

  it('HTML indexado com o hash antigo (sem versão dos trechos) é redividido na revisita', async () => {
    const { f, deps } = montar();
    await indexarDocumento(doc, deps);
    f.paginas.get(doc.url)!.hash = 'hash-da-divisao-antiga';
    expect(await indexarDocumento(doc, deps)).toBe('alterada');
  });

  it('seções (perguntas frequentes) viram trechos próprios no fim, só em HTML; mudar as seções reindexa', async () => {
    const { f, deps } = montar();
    const secao = 'Pergunta: Posso fazer Vestibular e SiSU?\nResposta: Sim; se aprovado nos dois, escolhe uma vaga.';
    await indexarDocumento({ ...doc, secoes: [secao] }, deps);
    const textos = f.trechos().map((t) => String(t.texto));
    expect(textos.at(-1)).toBe(secao);
    expect(f.fts().length).toBe(textos.length);
    expect(await indexarDocumento({ ...doc, secoes: [secao] }, deps)).toBe('igual');
    expect(await indexarDocumento({ ...doc, secoes: [secao + ' Mudou.'] }, deps)).toBe('alterada');
    const lista = montar();
    await indexarDocumento({ ...doc, tipo: 'lista', secoes: [secao] }, lista.deps);
    expect(lista.f.trechos().map((t) => String(t.texto))).not.toContain(secao);
  });

  it('mesmo documento de novo é igual e não escreve nada', async () => {
    const { f, deps } = montar();
    await indexarDocumento(doc, deps);
    const ups = f.registro.upserts.length;
    const dels = f.registro.deletes;
    expect(await indexarDocumento(doc, { ...deps, agora: () => '2026-12-01T00:00:00Z' })).toBe('igual');
    expect(f.registro.upserts.length).toBe(ups);
    expect(f.registro.apagados.length).toBe(0);
    expect(f.registro.deletes).toBe(dels);
    expect(f.paginas.get(doc.url)!.data_vista).toBe('2026-12-01T00:00:00Z');
  });

  it('documento alterado troca os trechos e apaga só os ids obsoletos', async () => {
    const { f, deps } = montar();
    await indexarDocumento({ ...doc, texto: paragrafos(8) }, deps);
    const antigos = f.trechos().map((t) => t.id);
    expect(antigos.length).toBeGreaterThan(1);
    expect(await indexarDocumento({ ...doc, texto: paragrafos(1, 'Outro') }, deps)).toBe('alterada');
    const esperados = [idTrecho(doc.url, 0)];
    expect([...f.registro.apagados[0]!].sort()).toEqual(antigos.filter((id) => !esperados.includes(id)).sort());
    expect(f.registro.apagados).toHaveLength(1);
    expect(f.trechos().map((t) => t.id)).toEqual(esperados);
    expect(f.fts().map((t) => t.trecho_id)).toEqual(esperados);
  });

  it('falha no meio dos inserts (e no registro do erro) não deixa o documento como igual', async () => {
    const inj = { insertTrechoN: 2, upsertErro: true };
    const { f, deps } = montar(inj);
    const d = { ...doc, texto: paragrafos(6) };
    expect(await indexarDocumento(d, deps)).toBe('erro');
    expect(f.paginas.get(d.url)).toMatchObject({ hash: null, status: 'indexando' });
    inj.insertTrechoN = -1;
    expect(await indexarDocumento(d, deps)).not.toBe('igual');
    const ids = f.trechos().map((t) => t.id).sort();
    expect(ids).toEqual(Array.from({ length: ids.length }, (_, i) => idTrecho(d.url, i)).sort());
    expect(ids.length).toBeGreaterThan(1);
    expect(f.paginas.get(d.url)).toMatchObject({ status: 'ok' });
  });

  it('falha no meio registra status erro com falhas=1', async () => {
    const { f, deps } = montar({ insertTrechoN: 1 });
    expect(await indexarDocumento(doc, deps)).toBe('erro');
    expect(f.paginas.get(doc.url)).toMatchObject({ status: 'erro', falhas: 1, erro: 'D1 indisponível' });
  });

  it('grava indexando antes de qualquer DELETE', async () => {
    const { f, deps } = montar();
    await indexarDocumento({ ...doc, texto: paragrafos(4) }, deps);
    f.registro.eventos.length = 0;
    await indexarDocumento({ ...doc, texto: paragrafos(2, 'Outro') }, deps);
    const ev = f.registro.eventos;
    expect(ev.indexOf('paginas:indexando')).toBeGreaterThanOrEqual(0);
    expect(ev.indexOf('paginas:indexando')).toBeLessThan(ev.indexOf('delete'));
  });

  it('texto vazio é vazia e não chama o embedder', async () => {
    const { f, deps, embeds } = montar();
    expect(await indexarDocumento({ ...doc, texto: '  ' }, deps)).toBe('vazia');
    expect(embeds()).toBe(0);
    expect(f.paginas.get(doc.url)).toMatchObject({ status: 'vazia' });
  });

  it('data inválida usa agora()', async () => {
    const { f, deps } = montar();
    await indexarDocumento({ ...doc, data: '' }, deps);
    expect(f.registro.upserts.flat()[0]!.metadata.data).toBe('2026-11-12T00:00:00Z');
  });
});

describe('teto de vetores', () => {
  it('documento novo acima do restante devolve teto sem embedder nem escrita', async () => {
    const t = { restante: 2 };
    const { f, deps, embeds, consumos } = montar({}, t);
    const d = { ...doc, texto: paragrafos(6) };
    expect(await indexarDocumento(d, deps)).toBe('teto');
    expect(embeds()).toBe(0);
    expect(f.paginas.size).toBe(0);
    expect(f.registro.upserts).toHaveLength(0);
    expect(consumos).toEqual([]);
  });

  it('só o acréscimo conta: alterado com 1 trecho a mais cabe em restante 1 e consome 1', async () => {
    const t = { restante: 100 };
    const { f, deps, consumos } = montar({}, t);
    expect(dividirEmTrechos(paragrafos(4))).toHaveLength(2);
    expect(dividirEmTrechos(paragrafos(5))).toHaveLength(3);
    await indexarDocumento({ ...doc, tipo: 'pdf', texto: paragrafos(4) }, deps);
    const antes = f.trechos().length;
    consumos.length = 0;
    t.restante = 1;
    expect(await indexarDocumento({ ...doc, tipo: 'pdf', texto: paragrafos(5) + '\n\n' + paragrafos(1, 'Extra') }, deps)).toBe('alterada');
    const depois = f.trechos().length;
    expect(depois - antes).toBe(1);
    expect(consumos).toEqual([1]);
  });

  it('trechos a menos consomem número negativo', async () => {
    const t = { restante: 100 };
    const { f, deps, consumos } = montar({}, t);
    await indexarDocumento({ ...doc, texto: paragrafos(8) }, deps);
    const antes = f.trechos().length;
    consumos.length = 0;
    await indexarDocumento({ ...doc, texto: paragrafos(1, 'Outro') }, deps);
    expect(consumos).toEqual([f.trechos().length - antes]);
    expect(consumos[0]!).toBeLessThan(0);
  });
});

describe('registrarErro e removerPagina', () => {
  const e = { site, url: doc.url, titulo: doc.titulo, data: doc.data, tipo: 'pdf' as const, processo: 'geral', ano: 2026 };

  it('registrarErro devolve 1 e depois 2 para a mesma URL', async () => {
    const { f, deps } = montar();
    expect(await registrarErro(e, 'HTTP 404', deps)).toBe(1);
    expect(await registrarErro(e, 'HTTP 404', deps)).toBe(2);
    expect(f.paginas.get(e.url)).toMatchObject({ status: 'erro', falhas: 2, erro: 'HTTP 404', tipo: 'pdf' });
  });

  it('registrarErro em página já ok mantém ok, hash e trechos; conta a falha', async () => {
    const { f, deps } = montar();
    await indexarDocumento({ ...doc, texto: paragrafos(4) }, deps);
    const antes = f.paginas.get(e.url)!;
    const hash = antes.hash;
    const trechos = f.trechos().length;
    expect(await registrarErro(e, 'HTTP 500', deps)).toBe(1);
    expect(f.paginas.get(e.url)).toMatchObject({ status: 'ok', falhas: 1, erro: 'HTTP 500', hash });
    expect(f.trechos()).toHaveLength(trechos);
  });

  it('revisita igual depois de uma falha passageira limpa o erro antigo e zera as falhas', async () => {
    const { f, deps } = montar();
    await indexarDocumento(doc, deps);
    await registrarErro(e, 'fetch failed', deps);
    expect(await indexarDocumento(doc, { ...deps, agora: () => '2026-12-16T00:00:00Z' })).toBe('igual');
    expect(f.paginas.get(doc.url)).toMatchObject({ status: 'ok', falhas: 0, erro: null, data_vista: '2026-12-16T00:00:00Z' });
  });

  it('registrarErro em URL nova ou não ok vira erro', async () => {
    const { f, deps } = montar();
    await registrarErro(e, 'HTTP 500', deps);
    expect(f.paginas.get(e.url)).toMatchObject({ status: 'erro', falhas: 1 });
  });

  it('removerPagina apaga vetores, trechos e FTS e marca removida', async () => {
    const { f, deps } = montar();
    await indexarDocumento({ ...doc, texto: paragrafos(4) }, deps);
    const ids = f.trechos().map((t) => t.id);
    await removerPagina(doc.url, deps);
    expect([...f.registro.apagados[0]!].sort()).toEqual([...ids].sort());
    expect(f.trechos()).toHaveLength(0);
    expect(f.fts()).toHaveLength(0);
    expect(f.paginas.get(doc.url)).toMatchObject({ status: 'removida' });
  });

  describe('página do PDF (checklist, item 7)', () => {
    // Palavras únicas: num texto repetitivo o começo de um trecho casaria antes da hora.
    const texto = Array.from({ length: 6 }, (_, i) => `Parágrafo ${i} ` + Array.from({ length: 300 }, (_, j) => `p${i}w${j}`).join(' ')).join(String.fromCharCode(10, 10));
    const meio = texto.indexOf('Parágrafo 3');
    const pdf = { ...doc, url: 'https://coperse.furg.br/e.pdf', tipo: 'pdf' as const, texto, inicioPaginas: [0, meio] };

    it('grava a página de cada trecho', async () => {
      const { f, deps } = montar();
      expect(await indexarDocumento(pdf, deps)).toBe('nova');
      const pags = f.trechos().map((t) => t.pagina);
      expect(pags[0]).toBe(1);
      expect(pags.at(-1)).toBe(2);
    });

    it('PDF igual indexado sem página ganha a página sem novo embedding', async () => {
      const { f, deps, embeds } = montar();
      await indexarDocumento({ ...pdf, inicioPaginas: undefined }, deps);
      expect(f.trechos().every((t) => t.pagina == null)).toBe(true);
      const antes = embeds();
      expect(await indexarDocumento(pdf, deps)).toBe('igual');
      expect(embeds()).toBe(antes);
      expect(f.trechos()[0]!.pagina).toBe(1);
      expect(f.trechos().at(-1)!.pagina).toBe(2);
    });
  });
});
