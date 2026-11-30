import { codeOnly, runPythonCheck } from './python-check';

const rulesFor = (code: string) => runPythonCheck(code, 'app.py').map((f) => f.ruleId);

describe('runPythonCheck', () => {
  describe('eval and exec built-ins', () => {
    it('flags the eval() and exec() built-ins', () => {
      expect(rulesFor('result = eval(user_input)')).toEqual(['python/no-eval']);
      expect(rulesFor('exec(code)')).toEqual(['python/no-exec']);
    });

    // Reported false positive: PyTorch's nn.Module.eval() flagged as eval().
    it('ignores methods that happen to be named eval or exec', () => {
      expect(rulesFor('model.eval()')).toEqual([]);
      expect(rulesFor('    self.model.eval()  # switch to inference')).toEqual([]);
      expect(rulesFor('total = df.eval("a + b")')).toEqual([]);
      expect(rulesFor('cursor.exec(query)')).toEqual([]);
      expect(rulesFor('def my_eval(x):')).toEqual([]);
    });

    it('ignores eval mentioned in comments, strings and docstrings', () => {
      expect(rulesFor('# never call eval(x) here')).toEqual([]);
      expect(rulesFor('print("do not use eval(x)")')).toEqual([]);
      expect(rulesFor('def f():\n    """\n    Avoids eval(x) and os.system(cmd).\n    """\n    return 1')).toEqual([]);
    });
  });

  describe('shell execution', () => {
    it('flags shell commands built from variables', () => {
      expect(rulesFor('os.system(cmd)')).toEqual(['python/no-os-system']);
      expect(rulesFor('os.system(f"rm -rf {path}")')).toEqual(['python/no-os-system']);
      expect(rulesFor('subprocess.run(cmd, shell=True)')).toEqual(['python/subprocess-shell']);
      expect(rulesFor('subprocess.run(build(cmd), shell=True)')).toEqual(['python/subprocess-shell']);
    });

    it('ignores fixed commands and subprocess without a shell', () => {
      expect(rulesFor('os.system("clear")')).toEqual([]);
      expect(rulesFor('subprocess.run(["git", "status"], check=True)')).toEqual([]);
      expect(rulesFor('subprocess.run("make build", shell=True)')).toEqual([]);
    });
  });

  describe('SQL', () => {
    it('flags queries built with string formatting', () => {
      expect(rulesFor('cursor.execute(f"SELECT * FROM users WHERE id = {user_id}")')).toEqual(['python/sql-string-build']);
      expect(rulesFor('cursor.execute("SELECT * FROM t WHERE id = %s" % uid)')).toEqual(['python/sql-string-build']);
      expect(rulesFor('cursor.execute("SELECT * FROM t WHERE id = {}".format(uid))')).toEqual(['python/sql-string-build']);
      expect(rulesFor('session.execute(text(f"DELETE FROM t WHERE id = {uid}"))')).toEqual(['python/sql-string-build']);
    });

    // Reported noise: every SQLAlchemy import was flagged for review.
    it('ignores imports, parameterized queries and non-SQL calls', () => {
      expect(rulesFor('from sqlalchemy import create_engine, text')).toEqual([]);
      expect(rulesFor('cursor.execute("SELECT * FROM t WHERE id = %s", (uid,))')).toEqual([]);
      expect(rulesFor('session.execute(text("SELECT * FROM t WHERE id = :id"), {"id": uid})')).toEqual([]);
      expect(rulesFor('st.text(f"Hello {name}")')).toEqual([]);
      expect(rulesFor('user.update(name=new_name)')).toEqual([]);
    });
  });

  describe('yaml', () => {
    it('flags yaml.load without a safe loader and allows the safe forms', () => {
      expect(rulesFor('data = yaml.load(f)')).toEqual(['python/yaml-load']);
      expect(rulesFor('data = yaml.load(f, Loader=yaml.SafeLoader)')).toEqual([]);
      expect(rulesFor('data = yaml.safe_load(f)')).toEqual([]);
    });
  });

  it('gives each finding a plain-language title', () => {
    const [finding] = runPythonCheck('eval(x)', 'app.py');
    expect(finding.title).toBe('eval() runs code built at runtime');
    expect(finding.line).toBe(1);
  });

  it('only checks Python files', () => {
    expect(runPythonCheck('eval(x)', 'app.js')).toEqual([]);
  });
});

describe('codeOnly', () => {
  it('blanks strings and drops comments, keeping the quotes', () => {
    expect(codeOnly(['run(f"rm {x}")  # eval(y)'])).toEqual(['run(f"")  ']);
    expect(codeOnly(["x = 'it\\'s'"])).toEqual(['x = ""']);
  });

  it('carries a triple-quoted string across lines', () => {
    expect(codeOnly(['s = """start', 'eval(x)', 'end""" + y'])).toEqual(['s = "', '', '" + y']);
  });
});
