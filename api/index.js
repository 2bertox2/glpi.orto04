const express = require('express');
const cors = require('cors');
const { Pool } = require('pg');
const path = require('path');

const app = express();
app.use(cors());
app.use(express.json());

const pool = new Pool({
  connectionString: process.env.DATABASE_URL
});

const SENHA_MESTRE = 'orto0421@';
const SITUACOES_IP_VALIDAS = new Set(['ativo', 'desativado', 'reservado']);
const CORES_STATUS_IPS = [
  '#4ade80', '#f87171', '#22d3ee', '#fb923c', '#facc15', '#f97316',
  '#79c0ff', '#a3e635', '#f472b6', '#c084fc', '#2dd4bf', '#34d399',
  '#fbbf24', '#fb7185', '#a78bfa', '#38bdf8', '#818cf8', '#e879f9'
];
const CONFIGURACOES_PADRAO = {
  tipos_estoque: [
    'Servidor', 'Switch', 'Roteador', 'Coletor de Dados', 'Terminal',
    'Notebook', 'DVR', 'PC', 'Catraca', 'Relógio de Ponto',
    'Impressora Simpress', 'Impressora Própria', 'Impressora Zebra',
    'Impressora Híbrida', 'NVR', 'Teclado', 'Mouse',
    'Kit Teclado e Mouse sem Fio', 'Filtro de Linha', 'Outros'
  ].map(rotulo => ({ valor: criarIdentificador(rotulo), rotulo, controle_quantidade: false })),
  status_ips: [
    ['livre', 'Livre', '#4ade80'],
    ['servidor', 'Servidor', '#f87171'],
    ['switch', 'Switch', '#22d3ee'],
    ['roteador_industrial', 'Roteador Industrial', '#fb923c'],
    ['coletor_de_dados', 'Coletor de Dados', '#facc15'],
    ['maquina_industrial', 'Máquina Industrial', '#f97316'],
    ['terminal', 'Terminal', '#79c0ff'],
    ['notebook', 'Notebook', '#a3e635'],
    ['dvr', 'DVR', '#f472b6'],
    ['pc', 'PC', '#c084fc'],
    ['catraca', 'Catraca', '#2dd4bf'],
    ['relogio_de_ponto', 'Relógio de Ponto', '#34d399'],
    ['impressora_simpress', 'Impressora Simpress', '#fbbf24'],
    ['impressora_propria', 'Impressora Própria', '#fb7185'],
    ['impressora_zebra', 'Impressora Zebra', '#a78bfa'],
    ['impressora_hibrida', 'Impressora Híbrida', '#f97316'],
    ['roteador_paineis', 'Roteador Painéis', '#38bdf8'],
    ['roteador_adm', 'Roteador ADM', '#818cf8'],
    ['nvr', 'NVR', '#e879f9']
  ].map(([valor, rotulo, cor]) => ({ valor, rotulo, cor })),
  campos_estoque: {}
};

function criarIdentificador(texto) {
  return texto.normalize('NFD').replace(/[\u0300-\u036f]/g, '')
    .toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '');
}

async function garantirTabelaConfiguracoes() {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS app_configuracoes (
      chave TEXT PRIMARY KEY,
      valor JSONB NOT NULL
    )
  `);
  for (const [chave, valor] of Object.entries(CONFIGURACOES_PADRAO)) {
    await pool.query(
      'INSERT INTO app_configuracoes (chave, valor) VALUES ($1, $2::jsonb) ON CONFLICT (chave) DO NOTHING',
      [chave, JSON.stringify(valor)]
    );
  }
}

let prepararCamposEstoquePromise;
async function garantirColunaCamposEstoque() {
  if (!prepararCamposEstoquePromise) {
    prepararCamposEstoquePromise = pool.query(`
      ALTER TABLE estoque
      ADD COLUMN IF NOT EXISTS campos_personalizados JSONB NOT NULL DEFAULT '{}'::jsonb
    `).then(() => pool.query(`
      ALTER TABLE estoque
      ADD COLUMN IF NOT EXISTS quantidade INTEGER NOT NULL DEFAULT 1
    `)).catch(error => {
      prepararCamposEstoquePromise = null;
      throw error;
    });
  }
  await prepararCamposEstoquePromise;
}

let prepararEnderecoServidoresPromise;
async function garantirColunaEnderecoServidores() {
  if (!prepararEnderecoServidoresPromise) {
    prepararEnderecoServidoresPromise = pool.query(`
      ALTER TABLE servidores
      ADD COLUMN IF NOT EXISTS endereco TEXT NOT NULL DEFAULT ''
    `).catch(error => {
      prepararEnderecoServidoresPromise = null;
      throw error;
    });
  }
  await prepararEnderecoServidoresPromise;
}

let prepararSituacaoIpsPromise;
async function garantirColunaSituacaoIps() {
  if (!prepararSituacaoIpsPromise) {
    prepararSituacaoIpsPromise = pool.query(`
      ALTER TABLE rede_ips
      ADD COLUMN IF NOT EXISTS situacao_ip TEXT NOT NULL DEFAULT 'ativo'
    `).catch(error => {
      prepararSituacaoIpsPromise = null;
      throw error;
    });
  }
  await prepararSituacaoIpsPromise;
}

async function validarCamposPersonalizadosEstoque(tipoEquipamento, valores) {
  if (!valores || typeof valores !== 'object' || Array.isArray(valores)) {
    return { erro: 'Os campos personalizados enviados são inválidos.' };
  }

  await garantirTabelaConfiguracoes();
  const { rows } = await pool.query(
    'SELECT chave, valor FROM app_configuracoes WHERE chave IN ($1, $2)',
    ['tipos_estoque', 'campos_estoque']
  );
  const configuracoes = Object.fromEntries(rows.map(row => [row.chave, row.valor]));
  const tipo = (configuracoes.tipos_estoque || []).find(item => item.rotulo === tipoEquipamento);
  const definicoes = tipo && configuracoes.campos_estoque[tipo.valor]
    ? configuracoes.campos_estoque[tipo.valor]
    : [];
  const idsPermitidos = new Set(definicoes.map(campo => campo.id));
  if (Object.keys(valores).some(id => !idsPermitidos.has(id))) {
    return { erro: 'Há campos personalizados que não pertencem a este tipo de equipamento.' };
  }

  const normalizados = {};
  for (const campo of definicoes) {
    const bruto = valores[campo.id];
    if (bruto != null && !['string', 'number'].includes(typeof bruto)) {
      return { erro: `O valor do campo "${campo.nome}" é inválido.` };
    }
    const texto = bruto == null ? '' : String(bruto).trim();
    if (!texto) {
      if (campo.obrigatorio) return { erro: `Preencha o campo "${campo.nome}".` };
      continue;
    }

    if (campo.tipo === 'texto') {
      if (typeof bruto !== 'string') return { erro: `Informe um texto válido para "${campo.nome}".` };
      if (texto.length > 2000) return { erro: `O campo "${campo.nome}" excede 2000 caracteres.` };
      normalizados[campo.id] = texto;
    } else if (campo.tipo === 'numero') {
      if (!/^-?(?:\d+\.?\d*|\.\d+)$/.test(texto)) return { erro: `Informe um número válido para "${campo.nome}".` };
      const numero = Number(texto);
      if (!Number.isFinite(numero)) return { erro: `Informe um número válido para "${campo.nome}".` };
      normalizados[campo.id] = numero;
    } else if (campo.tipo === 'data') {
      const data = new Date(`${texto}T00:00:00.000Z`);
      if (typeof bruto !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(texto) || Number.isNaN(data.getTime()) || data.toISOString().slice(0, 10) !== texto) {
        return { erro: `Informe uma data válida para "${campo.nome}".` };
      }
      normalizados[campo.id] = texto;
    } else if (campo.tipo === 'opcao') {
      if (typeof bruto !== 'string') return { erro: `Selecione uma opção válida para "${campo.nome}".` };
      if (!campo.opcoes.includes(texto)) return { erro: `Selecione uma opção válida para "${campo.nome}".` };
      normalizados[campo.id] = texto;
    } else {
      return { erro: `O tipo do campo "${campo.nome}" não é suportado.` };
    }
  }
  return { valores: normalizados };
}

// Middleware de Autenticação
app.use((req, res, next) => {
  if (!req.path.startsWith('/api/')) return next();
  if (req.headers.authorization !== SENHA_MESTRE) {
    return res.status(401).json({ error: 'Acesso não autorizado.' });
  }
  next();
});

// ROTAS DE SERVIDORES
app.get('/api/servers', async (req, res) => {
  try {
    await garantirColunaEnderecoServidores();
    const { rows } = await pool.query('SELECT * FROM servidores ORDER BY id ASC');
    res.json(rows);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

app.post('/api/servers', async (req, res) => {
  try {
    const { nome, descricao } = req.body;
    const temEndereco = typeof req.body.endereco === 'string';
    const endereco = temEndereco ? req.body.endereco.trim() : '';
    if (endereco.length > 255) {
      return res.status(400).json({ error: 'O endereço deve ter até 255 caracteres.' });
    }
    const query = `
      INSERT INTO servidores (nome, descricao, endereco) VALUES ($1, $2, $3)
      ON CONFLICT (nome) DO UPDATE SET
        descricao = EXCLUDED.descricao,
        endereco = CASE WHEN $4 THEN EXCLUDED.endereco ELSE servidores.endereco END
      RETURNING *;
    `;
    await garantirColunaEnderecoServidores();
    const result = await pool.query(query, [nome, descricao || '', endereco, temEndereco]);
    res.json(result.rows[0]);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

app.put('/api/servers', async (req, res) => {
  const id = Number(req.body.id);
  const nome = typeof req.body.nome === 'string' ? req.body.nome.trim() : '';
  const descricao = typeof req.body.descricao === 'string' ? req.body.descricao.trim() : '';
  const temEndereco = typeof req.body.endereco === 'string';
  const endereco = temEndereco ? req.body.endereco.trim() : '';
  if (!Number.isInteger(id) || id < 1 || !nome) {
    return res.status(400).json({ error: 'Informe um servidor válido.' });
  }
  if (endereco.length > 255) {
    return res.status(400).json({ error: 'O endereço deve ter até 255 caracteres.' });
  }

  let client;
  try {
    await garantirColunaEnderecoServidores();
    client = await pool.connect();
    await client.query('BEGIN');
    const atual = await client.query('SELECT nome FROM servidores WHERE id = $1 FOR UPDATE', [id]);
    if (!atual.rowCount) {
      await client.query('ROLLBACK');
      return res.status(404).json({ error: 'Servidor não encontrado.' });
    }
    const duplicado = await client.query('SELECT id FROM servidores WHERE LOWER(nome) = LOWER($1) AND id <> $2', [nome, id]);
    if (duplicado.rowCount) {
      await client.query('ROLLBACK');
      return res.status(409).json({ error: 'Já existe um servidor com esse nome.' });
    }
    const nomeAnterior = atual.rows[0].nome;
    const result = await client.query(
      'UPDATE servidores SET nome = $1, descricao = $2, endereco = CASE WHEN $4 THEN $5 ELSE endereco END WHERE id = $3 RETURNING *',
      [nome, descricao, id, temEndereco, endereco]
    );
    await client.query('UPDATE rede_ips SET servidor_alvo = $1 WHERE servidor_alvo = $2', [nome, nomeAnterior]);
    await client.query('COMMIT');
    res.json(result.rows[0]);
  } catch (error) {
    if (client) await client.query('ROLLBACK');
    res.status(500).json({ error: error.message });
  } finally {
    if (client) client.release();
  }
});

app.delete('/api/servers', async (req, res) => {
  try {
    await pool.query('DELETE FROM servidores WHERE id = $1', [req.query.id]);
    res.json({ message: 'Deletado' });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});


// ROTAS DE MODELOS DE TERMINAL

app.get('/api/models', async (req, res) => {
  try {
    const { rows } = await pool.query('SELECT * FROM modelos_terminal ORDER BY id ASC');
    res.json(rows);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

app.post('/api/models', async (req, res) => {
  try {
    const { nome, descricao } = req.body;
    const query = `
      INSERT INTO modelos_terminal (nome, descricao) VALUES ($1, $2)
      ON CONFLICT (nome) DO UPDATE SET descricao = EXCLUDED.descricao
      RETURNING *;
    `;
    const result = await pool.query(query, [nome, descricao || '']);
    res.json(result.rows[0]);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

app.put('/api/models', async (req, res) => {
  const id = Number(req.body.id);
  const nome = typeof req.body.nome === 'string' ? req.body.nome.trim() : '';
  const descricao = typeof req.body.descricao === 'string' ? req.body.descricao.trim() : '';
  if (!Number.isInteger(id) || id < 1 || !nome) {
    return res.status(400).json({ error: 'Informe um modelo válido.' });
  }

  let client;
  try {
    client = await pool.connect();
    await client.query('BEGIN');
    const atual = await client.query('SELECT nome FROM modelos_terminal WHERE id = $1 FOR UPDATE', [id]);
    if (!atual.rowCount) {
      await client.query('ROLLBACK');
      return res.status(404).json({ error: 'Modelo não encontrado.' });
    }
    const duplicado = await client.query('SELECT id FROM modelos_terminal WHERE LOWER(nome) = LOWER($1) AND id <> $2', [nome, id]);
    if (duplicado.rowCount) {
      await client.query('ROLLBACK');
      return res.status(409).json({ error: 'Já existe um modelo com esse nome.' });
    }
    const nomeAnterior = atual.rows[0].nome;
    const result = await client.query(
      'UPDATE modelos_terminal SET nome = $1, descricao = $2 WHERE id = $3 RETURNING *',
      [nome, descricao, id]
    );
    await client.query('UPDATE rede_ips SET modelo_terminal = $1 WHERE modelo_terminal = $2', [nome, nomeAnterior]);
    await client.query('COMMIT');
    res.json(result.rows[0]);
  } catch (error) {
    if (client) await client.query('ROLLBACK');
    res.status(500).json({ error: error.message });
  } finally {
    if (client) client.release();
  }
});

app.delete('/api/models', async (req, res) => {
  try {
    await pool.query('DELETE FROM modelos_terminal WHERE id = $1', [req.query.id]);
    res.json({ message: 'Deletado' });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// ROTAS DE CONFIGURACAO DE TIPOS E STATUS
app.get('/api/configuracoes', async (req, res) => {
  try {
    await garantirTabelaConfiguracoes();
    const { rows } = await pool.query('SELECT chave, valor FROM app_configuracoes');
    res.json(Object.fromEntries(rows.map(row => [row.chave, row.valor])));
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

app.post('/api/configuracoes/estoque/:tipo/campos', async (req, res) => {
  const { tipo } = req.params;
  const nome = typeof req.body.nome === 'string' ? req.body.nome.trim() : '';
  const tipoCampo = req.body.tipo;
  const obrigatorio = req.body.obrigatorio === true;
  const opcoes = Array.isArray(req.body.opcoes)
    ? req.body.opcoes.map(opcao => typeof opcao === 'string' ? opcao.trim() : '')
    : [];
  const tiposPermitidos = ['texto', 'numero', 'data', 'opcao'];
  if (!nome || nome.length > 80 || !tiposPermitidos.includes(tipoCampo)) {
    return res.status(400).json({ error: 'Informe um nome válido e um tipo de campo suportado.' });
  }
  if (tipoCampo === 'opcao' && (!opcoes.length || opcoes.length > 50 || opcoes.some(opcao => !opcao || opcao.length > 80))) {
    return res.status(400).json({ error: 'Campos de opção precisam ter de 1 a 50 opções válidas.' });
  }
  if (tipoCampo === 'opcao' && new Set(opcoes.map(opcao => opcao.toLowerCase())).size !== opcoes.length) {
    return res.status(400).json({ error: 'As opções não podem se repetir.' });
  }

  const campo = {
    id: criarIdentificador(nome),
    nome,
    tipo: tipoCampo,
    obrigatorio,
    opcoes: tipoCampo === 'opcao' ? opcoes : []
  };
  if (!campo.id) return res.status(400).json({ error: 'O nome do campo precisa conter letras ou números.' });

  let client;
  try {
    await garantirTabelaConfiguracoes();
    client = await pool.connect();
    await client.query('BEGIN');
    const { rows } = await client.query(
      'SELECT chave, valor FROM app_configuracoes WHERE chave IN ($1, $2) FOR UPDATE',
      ['tipos_estoque', 'campos_estoque']
    );
    const configuracoes = Object.fromEntries(rows.map(row => [row.chave, row.valor]));
    const tipoConfigurado = (configuracoes.tipos_estoque || []).find(item => item.valor === tipo);
    if (!tipoConfigurado) {
      await client.query('ROLLBACK');
      return res.status(404).json({ error: 'Tipo de equipamento não encontrado.' });
    }

    const camposPorTipo = configuracoes.campos_estoque || {};
    const campos = camposPorTipo[tipo] || [];
    if (campos.some(item => item.id === campo.id || item.nome.toLowerCase() === nome.toLowerCase())) {
      await client.query('ROLLBACK');
      return res.status(409).json({ error: 'Já existe um campo com esse nome para este tipo.' });
    }
    camposPorTipo[tipo] = [...campos, campo];
    await client.query(
      'UPDATE app_configuracoes SET valor = $1::jsonb WHERE chave = $2',
      [JSON.stringify(camposPorTipo), 'campos_estoque']
    );
    await client.query('COMMIT');
    res.status(201).json(campo);
  } catch (error) {
    if (client) await client.query('ROLLBACK');
    res.status(500).json({ error: error.message });
  } finally {
    if (client) client.release();
  }
});

app.put('/api/configuracoes/estoque/:tipo/campos/:campoId', async (req, res) => {
  const { tipo, campoId } = req.params;
  const nome = typeof req.body.nome === 'string' ? req.body.nome.trim() : '';
  const tipoCampo = req.body.tipo;
  const obrigatorio = req.body.obrigatorio === true;
  const opcoes = Array.isArray(req.body.opcoes)
    ? req.body.opcoes.map(opcao => typeof opcao === 'string' ? opcao.trim() : '')
    : [];
  const tiposPermitidos = ['texto', 'numero', 'data', 'opcao'];
  if (!nome || nome.length > 80 || !tiposPermitidos.includes(tipoCampo)) {
    return res.status(400).json({ error: 'Informe um nome válido e um tipo de campo suportado.' });
  }
  if (tipoCampo === 'opcao' && (!opcoes.length || opcoes.length > 50 || opcoes.some(opcao => !opcao || opcao.length > 80))) {
    return res.status(400).json({ error: 'Campos de opção precisam ter de 1 a 50 opções válidas.' });
  }
  if (tipoCampo === 'opcao' && new Set(opcoes.map(opcao => opcao.toLowerCase())).size !== opcoes.length) {
    return res.status(400).json({ error: 'As opções não podem se repetir.' });
  }

  let client;
  try {
    await garantirColunaCamposEstoque();
    await garantirTabelaConfiguracoes();
    client = await pool.connect();
    await client.query('BEGIN');
    const { rows } = await client.query(
      'SELECT chave, valor FROM app_configuracoes WHERE chave IN ($1, $2) FOR UPDATE',
      ['tipos_estoque', 'campos_estoque']
    );
    const configuracoes = Object.fromEntries(rows.map(row => [row.chave, row.valor]));
    const tipoConfigurado = (configuracoes.tipos_estoque || []).find(item => item.valor === tipo);
    const camposPorTipo = configuracoes.campos_estoque || {};
    const campos = camposPorTipo[tipo] || [];
    const indiceCampo = campos.findIndex(campo => campo.id === campoId);
    if (!tipoConfigurado || indiceCampo < 0) {
      await client.query('ROLLBACK');
      return res.status(404).json({ error: 'Campo personalizado não encontrado.' });
    }
    if (campos.some(campo => campo.id !== campoId && campo.nome.toLowerCase() === nome.toLowerCase())) {
      await client.query('ROLLBACK');
      return res.status(409).json({ error: 'Já existe um campo com esse nome para este tipo.' });
    }

    const campoAtualizado = {
      ...campos[indiceCampo],
      nome,
      tipo: tipoCampo,
      obrigatorio,
      opcoes: tipoCampo === 'opcao' ? opcoes : []
    };
    const equipamentos = await client.query(
      'SELECT id, campos_personalizados FROM estoque WHERE tipo_equipamento = $1 FOR UPDATE',
      [tipoConfigurado.rotulo]
    );
    const valoresAtualizados = [];
    for (const equipamento of equipamentos.rows) {
      const valores = equipamento.campos_personalizados || {};
      const bruto = valores[campoId];
      const texto = bruto == null ? '' : String(bruto).trim();
      if (!texto) {
        if (obrigatorio) {
          await client.query('ROLLBACK');
          return res.status(409).json({ error: `Não é possível tornar "${nome}" obrigatório: há equipamentos sem valor preenchido.` });
        }
        valoresAtualizados.push({ id: equipamento.id, valores });
        continue;
      }

      let normalizado;
      if (tipoCampo === 'texto') {
        if (!['string', 'number'].includes(typeof bruto) || texto.length > 2000) {
          await client.query('ROLLBACK');
          return res.status(409).json({ error: `O valor existente de "${nome}" não é compatível com texto.` });
        }
        normalizado = texto;
      } else if (tipoCampo === 'numero') {
        if (!['string', 'number'].includes(typeof bruto) || !/^-?(?:\d+\.?\d*|\.\d+)$/.test(texto) || !Number.isFinite(Number(texto))) {
          await client.query('ROLLBACK');
          return res.status(409).json({ error: `O valor existente de "${nome}" não é compatível com número.` });
        }
        normalizado = Number(texto);
      } else if (tipoCampo === 'data') {
        const data = new Date(`${texto}T00:00:00.000Z`);
        if (typeof bruto !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(texto) || Number.isNaN(data.getTime()) || data.toISOString().slice(0, 10) !== texto) {
          await client.query('ROLLBACK');
          return res.status(409).json({ error: `O valor existente de "${nome}" não é compatível com data.` });
        }
        normalizado = texto;
      } else {
        if (typeof bruto !== 'string' || !opcoes.includes(texto)) {
          await client.query('ROLLBACK');
          return res.status(409).json({ error: `A nova lista de opções não inclui todos os valores existentes de "${nome}".` });
        }
        normalizado = texto;
      }
      valores[campoId] = normalizado;
      valoresAtualizados.push({ id: equipamento.id, valores });
    }

    campos[indiceCampo] = campoAtualizado;
    camposPorTipo[tipo] = campos;
    await client.query(
      'UPDATE app_configuracoes SET valor = $1::jsonb WHERE chave = $2',
      [JSON.stringify(camposPorTipo), 'campos_estoque']
    );
    for (const equipamento of valoresAtualizados) {
      await client.query(
        'UPDATE estoque SET campos_personalizados = $1::jsonb WHERE id = $2',
        [JSON.stringify(equipamento.valores), equipamento.id]
      );
    }
    await client.query('COMMIT');
    res.json(campoAtualizado);
  } catch (error) {
    if (client) await client.query('ROLLBACK');
    res.status(500).json({ error: error.message });
  } finally {
    if (client) client.release();
  }
});

app.delete('/api/configuracoes/estoque/:tipo/campos/:campoId', async (req, res) => {
  const { tipo, campoId } = req.params;
  let client;
  try {
    await garantirTabelaConfiguracoes();
    await garantirColunaCamposEstoque();
    client = await pool.connect();
    await client.query('BEGIN');
    const { rows } = await client.query(
      'SELECT chave, valor FROM app_configuracoes WHERE chave IN ($1, $2) FOR UPDATE',
      ['tipos_estoque', 'campos_estoque']
    );
    const configuracoes = Object.fromEntries(rows.map(row => [row.chave, row.valor]));
    const tipoConfigurado = (configuracoes.tipos_estoque || []).find(item => item.valor === tipo);
    const camposPorTipo = configuracoes.campos_estoque || {};
    const campos = camposPorTipo[tipo] || [];
    if (!tipoConfigurado || !campos.some(campo => campo.id === campoId)) {
      await client.query('ROLLBACK');
      return res.status(404).json({ error: 'Campo personalizado não encontrado.' });
    }

    camposPorTipo[tipo] = campos.filter(campo => campo.id !== campoId);
    await client.query(
      'UPDATE app_configuracoes SET valor = $1::jsonb WHERE chave = $2',
      [JSON.stringify(camposPorTipo), 'campos_estoque']
    );
    await client.query(
      'UPDATE estoque SET campos_personalizados = campos_personalizados - $1::text WHERE tipo_equipamento = $2',
      [campoId, tipoConfigurado.rotulo]
    );
    await client.query('COMMIT');
    res.json({ message: 'Campo removido.' });
  } catch (error) {
    if (client) await client.query('ROLLBACK');
    res.status(500).json({ error: error.message });
  } finally {
    if (client) client.release();
  }
});

app.post('/api/configuracoes/:chave', async (req, res) => {
  const { chave } = req.params;
  const isStatusIp = chave === 'status_ips';
  if (!isStatusIp && chave !== 'tipos_estoque') {
    return res.status(404).json({ error: 'Configuração não encontrada.' });
  }

  const rotulo = typeof req.body.nome === 'string' ? req.body.nome.trim() : '';
  if (!rotulo || rotulo.length > 80) {
    return res.status(400).json({ error: 'Informe um nome com até 80 caracteres.' });
  }

  const item = { valor: criarIdentificador(rotulo), rotulo };
  if (!isStatusIp) item.controle_quantidade = req.body.controle_quantidade === true;
  if (!item.valor) {
    return res.status(400).json({ error: 'O nome precisa conter letras ou números.' });
  }
  if (isStatusIp && ['all', 'antigos', 'livre'].includes(item.valor)) {
    return res.status(400).json({ error: 'Este identificador é reservado pelo mapa de IPs.' });
  }

  let client;
  try {
    await garantirTabelaConfiguracoes();
    client = await pool.connect();
    await client.query('BEGIN');
    const result = await client.query(
      'SELECT valor FROM app_configuracoes WHERE chave = $1 FOR UPDATE',
      [chave]
    );
    const items = result.rows[0].valor;
    if (items.some(current => current.valor === item.valor || current.rotulo.toLowerCase() === rotulo.toLowerCase())) {
      await client.query('ROLLBACK');
      return res.status(409).json({ error: 'Já existe uma opção com esse nome.' });
    }
    if (isStatusIp) {
      const hash = Array.from(item.valor).reduce((total, caractere) => total + caractere.charCodeAt(0), 0);
      item.cor = CORES_STATUS_IPS[hash % CORES_STATUS_IPS.length];
    }
    items.push(item);
    await client.query(
      'UPDATE app_configuracoes SET valor = $1::jsonb WHERE chave = $2',
      [JSON.stringify(items), chave]
    );
    await client.query('COMMIT');
    res.status(201).json(item);
  } catch (error) {
    if (client) await client.query('ROLLBACK');
    res.status(500).json({ error: error.message });
  } finally {
    if (client) client.release();
  }
});

app.put('/api/configuracoes/:chave', async (req, res) => {
  const { chave } = req.params;
  const isStatusIp = chave === 'status_ips';
  if (!isStatusIp && chave !== 'tipos_estoque') {
    return res.status(404).json({ error: 'Configuração não encontrada.' });
  }
  const valor = typeof req.body.valor === 'string' ? req.body.valor : '';
  const rotulo = typeof req.body.nome === 'string' ? req.body.nome.trim() : '';
  if (!valor || !rotulo || rotulo.length > 80) {
    return res.status(400).json({ error: 'Informe um cadastro e um nome com até 80 caracteres.' });
  }

  let client;
  try {
    if (!isStatusIp) await garantirColunaCamposEstoque();
    await garantirTabelaConfiguracoes();
    client = await pool.connect();
    await client.query('BEGIN');
    const result = await client.query(
      'SELECT valor FROM app_configuracoes WHERE chave = $1 FOR UPDATE',
      [chave]
    );
    const items = result.rows[0] && result.rows[0].valor;
    const item = (items || []).find(current => current.valor === valor);
    if (!item) {
      await client.query('ROLLBACK');
      return res.status(404).json({ error: 'Cadastro não encontrado.' });
    }
    if (items.some(current => current.valor !== valor && current.rotulo.toLowerCase() === rotulo.toLowerCase())) {
      await client.query('ROLLBACK');
      return res.status(409).json({ error: 'Já existe uma opção com esse nome.' });
    }

    const rotuloAnterior = item.rotulo;
    if (!isStatusIp) {
      const controlaQuantidade = typeof req.body.controle_quantidade === 'boolean'
        ? req.body.controle_quantidade
        : item.controle_quantidade === true;
      if (item.controle_quantidade === true && !controlaQuantidade) {
        const quantidadeEmLote = await client.query(
          'SELECT COUNT(*) FROM estoque WHERE tipo_equipamento = $1 AND quantidade > 1',
          [rotuloAnterior]
        );
        if (Number(quantidadeEmLote.rows[0].count) > 0) {
          await client.query('ROLLBACK');
          return res.status(409).json({ error: 'Reduza para 1 a quantidade dos equipamentos cadastrados antes de alterar este tipo para controle unitário.' });
        }
      }
      item.controle_quantidade = controlaQuantidade;
    }
    item.rotulo = rotulo;
    await client.query(
      'UPDATE app_configuracoes SET valor = $1::jsonb WHERE chave = $2',
      [JSON.stringify(items), chave]
    );
    if (!isStatusIp) {
      await client.query(
        'UPDATE estoque SET tipo_equipamento = $1 WHERE tipo_equipamento = $2',
        [rotulo, rotuloAnterior]
      );
    }
    await client.query('COMMIT');
    res.json(item);
  } catch (error) {
    if (client) await client.query('ROLLBACK');
    res.status(500).json({ error: error.message });
  } finally {
    if (client) client.release();
  }
});

app.delete('/api/configuracoes/:chave', async (req, res) => {
  const { chave } = req.params;
  const isStatusIp = chave === 'status_ips';
  if (!isStatusIp && chave !== 'tipos_estoque') {
    return res.status(404).json({ error: 'Configuração não encontrada.' });
  }

  const valor = typeof req.query.valor === 'string' ? req.query.valor : '';
  if (!valor || (isStatusIp && valor === 'livre')) {
    return res.status(400).json({ error: 'Esta opção não pode ser removida.' });
  }

  let client;
  try {
    await garantirTabelaConfiguracoes();
    client = await pool.connect();
    await client.query('BEGIN');
    const result = await client.query(
      'SELECT valor FROM app_configuracoes WHERE chave = $1 FOR UPDATE',
      [chave]
    );
    const items = result.rows[0].valor;
    const item = items.find(current => current.valor === valor);
    if (!item) {
      await client.query('ROLLBACK');
      return res.status(404).json({ error: 'Opção não encontrada.' });
    }

    const referencias = isStatusIp
      ? await client.query('SELECT COUNT(*) FROM rede_ips WHERE status = $1', [valor])
      : await client.query('SELECT COUNT(*) FROM estoque WHERE tipo_equipamento = $1', [item.rotulo]);
    if (Number(referencias.rows[0].count) > 0) {
      await client.query('ROLLBACK');
      return res.status(409).json({ error: 'Não é possível remover uma opção que está em uso.' });
    }

    const atualizados = items.filter(current => current.valor !== valor);
    await client.query(
      'UPDATE app_configuracoes SET valor = $1::jsonb WHERE chave = $2',
      [JSON.stringify(atualizados), chave]
    );
    if (!isStatusIp) {
      const camposResult = await client.query(
        'SELECT valor FROM app_configuracoes WHERE chave = $1 FOR UPDATE',
        ['campos_estoque']
      );
      const camposPorTipo = camposResult.rows[0].valor;
      delete camposPorTipo[item.valor];
      await client.query(
        'UPDATE app_configuracoes SET valor = $1::jsonb WHERE chave = $2',
        [JSON.stringify(camposPorTipo), 'campos_estoque']
      );
    }
    await client.query('COMMIT');
    res.json({ message: 'Opção removida.' });
  } catch (error) {
    if (client) await client.query('ROLLBACK');
    res.status(500).json({ error: error.message });
  } finally {
    if (client) client.release();
  }
});


// ROTAS DE ESTOQUE

app.get('/api/estoque', async (req, res) => {
  try {
    await garantirColunaCamposEstoque();
    const { rows } = await pool.query('SELECT * FROM estoque ORDER BY id DESC');
    res.json(rows);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

app.post('/api/estoque', async (req, res) => {
  try {
    const { id, tipo_equipamento, modelo, numero_serie, status, observacoes, campos_personalizados } = req.body;
    await garantirColunaCamposEstoque();
    await garantirTabelaConfiguracoes();
    const configuracoes = await pool.query(
      'SELECT valor FROM app_configuracoes WHERE chave = $1',
      ['tipos_estoque']
    );
    const tipoConfigurado = (configuracoes.rows[0] && configuracoes.rows[0].valor || [])
      .find(tipo => tipo.rotulo === tipo_equipamento);
    const controlaQuantidade = tipoConfigurado && tipoConfigurado.controle_quantidade === true;
    const quantidade = controlaQuantidade ? Number(req.body.quantidade) : 1;
    if (controlaQuantidade && (!Number.isInteger(quantidade) || quantidade < 1 || quantidade > 2147483647)) {
      return res.status(400).json({ error: 'Informe uma quantidade inteira maior que zero.' });
    }
    let valoresCampos = campos_personalizados;
    if (valoresCampos === undefined && id) {
      const atual = await pool.query(
        'SELECT tipo_equipamento, campos_personalizados FROM estoque WHERE id = $1',
        [id]
      );
      if (atual.rows[0] && atual.rows[0].tipo_equipamento === tipo_equipamento) {
        valoresCampos = atual.rows[0].campos_personalizados;
      }
    }
    const camposValidados = await validarCamposPersonalizadosEstoque(tipo_equipamento, valoresCampos || {});
    if (camposValidados.erro) return res.status(400).json({ error: camposValidados.erro });

    let result;
    if (id) {
      result = await pool.query(
        `UPDATE estoque SET tipo_equipamento = $1, modelo = $2, numero_serie = $3, quantidade = $4, status = $5, observacoes = $6, campos_personalizados = $7::jsonb, data_atualizacao = CURRENT_TIMESTAMP WHERE id = $8 RETURNING *`,
        [tipo_equipamento, modelo, numero_serie || '', quantidade, status, observacoes || '', JSON.stringify(camposValidados.valores), id]
      );
    } else {
      result = await pool.query(
        `INSERT INTO estoque (tipo_equipamento, modelo, numero_serie, quantidade, status, observacoes, campos_personalizados) VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb) RETURNING *`,
        [tipo_equipamento, modelo, numero_serie || '', quantidade, status, observacoes || '', JSON.stringify(camposValidados.valores)]
      );
    }
    res.json(result.rows[0]);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

app.delete('/api/estoque', async (req, res) => {
  try {
    await pool.query('DELETE FROM estoque WHERE id = $1', [req.query.id]);
    res.json({ message: 'Deletado' });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// ROTAS DE MAPA DE IPS

app.get('/api/ips', async (req, res) => {
  try {
    await garantirColunaSituacaoIps();
    const { rows } = await pool.query('SELECT * FROM rede_ips ORDER BY ip_suffix ASC');
    res.json(rows);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

app.post('/api/ips', async (req, res) => {
  try {
    const {
      ip_suffix, status, situacao_ip = 'ativo',
      usuario, local_uso, observacao, modelo_terminal, servidor_alvo
    } = req.body;
    if (!SITUACOES_IP_VALIDAS.has(situacao_ip)) {
      return res.status(400).json({ error: 'Selecione uma situação válida para o IP.' });
    }
    await garantirColunaSituacaoIps();
    const query = `
      INSERT INTO rede_ips (ip_suffix, status, situacao_ip, usuario, local_uso, observacao, modelo_terminal, servidor_alvo, data_atualizacao)
      VALUES ($1, $2, $3, $4, $5, $6, $7, $8, CURRENT_TIMESTAMP)
      ON CONFLICT (ip_suffix) DO UPDATE 
      SET status = EXCLUDED.status, situacao_ip = EXCLUDED.situacao_ip,
          usuario = EXCLUDED.usuario, local_uso = EXCLUDED.local_uso,
          observacao = EXCLUDED.observacao, modelo_terminal = EXCLUDED.modelo_terminal,
          servidor_alvo = EXCLUDED.servidor_alvo, data_atualizacao = CURRENT_TIMESTAMP
      RETURNING *;
    `;
    const result = await pool.query(query, [
      ip_suffix, status, situacao_ip, usuario || '', local_uso || '',
      observacao || '', modelo_terminal || '', servidor_alvo || ''
    ]);
    res.json(result.rows[0]);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

app.delete('/api/ips', async (req, res) => {
  try {
    await pool.query('DELETE FROM rede_ips WHERE ip_suffix = $1', [req.query.suffix]);
    res.json({ message: 'IP Zerado' });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});


// ROTAS DO BLOCO DE NOTAS

app.get('/api/notes', async (req, res) => {
  try {
    const { rows } = await pool.query('SELECT conteudo FROM bloco_notas WHERE id = 1');
    res.json(rows[0] || { conteudo: '' });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

app.post('/api/notes', async (req, res) => {
  try {
    const { conteudo } = req.body;
    let result = await pool.query(`UPDATE bloco_notas SET conteudo = $1, data_atualizacao = CURRENT_TIMESTAMP WHERE id = 1 RETURNING *`, [conteudo]);
    if (result.rowCount === 0) {
      result = await pool.query(`INSERT INTO bloco_notas (id, conteudo) VALUES (1, $1) RETURNING *`, [conteudo]);
    }
    res.json(result.rows[0]);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

if (require.main === module) {
  app.use(express.static(path.join(__dirname, '..')));
  const port = Number(process.env.PORT) || 3000;
  app.listen(port, () => {
    console.log(`Aplicação disponível em http://localhost:${port}`);
  });
}

module.exports = app;
