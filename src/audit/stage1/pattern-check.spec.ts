import { buildsSqlFromValues, runPatternCheck, withoutComments } from './pattern-check';

const rules = (code: string, file = 'Service.cs') => runPatternCheck(code, file).map((f) => f.ruleId);

describe('runPatternCheck: SQL built from values', () => {
  it.each([
    ['C# concatenation', 'var sql = "SELECT * FROM Users WHERE Id = " + id;', 'Repo.cs'],
    ['C# interpolation', 'var sql = $"DELETE FROM Orders WHERE Id = {orderId}";', 'Repo.cs'],
    ['C# string.Format', 'var sql = string.Format("SELECT * FROM T WHERE Id = {0}", id);', 'Repo.cs'],
    ['Java update', 'String q = "UPDATE accounts SET balance = " + amount;', 'Repo.java'],
    ['Java String.format', 'String q = String.format("SELECT * FROM t WHERE name = \'%s\'", name);', 'Repo.java'],
    ['Go Sprintf', 'q := fmt.Sprintf("SELECT * FROM users WHERE id = %s", id)', 'repo.go'],
    ['PHP concatenation', '$q = "SELECT * FROM users WHERE id = " . $id;', 'repo.php'],
    ['PHP interpolation', '$q = "SELECT * FROM users WHERE id = $id";', 'repo.php'],
    ['Ruby interpolation', 'User.find_by_sql("SELECT * FROM users WHERE id = #{params[:id]}")', 'repo.rb'],
    ['Kotlin template', 'val q = "SELECT * FROM users WHERE id = ${id}"', 'Repo.kt'],
    ['a column list with aliases', 'var sql = "SELECT u.Id AS UserId, COUNT(*) FROM Users u WHERE u.Name = \'" + name + "\'";', 'Repo.cs'],
    ['an insert', 'var sql = "INSERT INTO Logs (Msg) VALUES (\'" + msg + "\')";', 'Repo.cs'],
    ['continuation line', '            "WHERE Id = " + id;', 'Repo.cs'],
  ])('flags %s', (_name, line, file) => {
    expect(rules(line, file)).toEqual(['sql/string-built-query']);
  });

  // Reported false positives: words like "update" and "and" are not SQL.
  it.each([
    ['an English message with "and"', 'var msg = "Hello " + name + " and welcome back";'],
    ['"update" in a message', 'var msg = "Please UPDATE your profile: " + url;'],
    ['"select" in a message', 'Log("Select a plan from the list: " + plans);'],
    ['a parameterized query', 'var cmd = new SqlCommand("SELECT * FROM Users WHERE Id = @id", conn);'],
    ['a constant query', 'const string Sql = "SELECT * FROM Users WHERE Active = 1";'],
    ['a query split over constant strings', 'var sql = "SELECT * FROM Users " +'],
    ['"insert into" in a message', 'Toast("Insert into the form: " + field);'],
    ['"delete from" in a message', 'Toast("Delete from your list: " + item);'],
    ['"update ... set" in a message', 'var msg = "Update your settings set by " + admin;'],
    ['a commented-out query', '// var sql = "SELECT * FROM Users WHERE Id = " + id;'],
    ['a query in a block comment', '/* "DELETE FROM Users WHERE Id = " + id */'],
    ['a Go placeholder', 'db.Query("SELECT * FROM users WHERE id = $1", id)'],
  ])('ignores %s', (_name, line) => {
    expect(rules(line, line.includes('$1') ? 'repo.go' : 'Service.cs')).toEqual([]);
  });

  it('ignores a plain "{0}" string that is not a format call', () => {
    expect(buildsSqlFromValues('var sql = "SELECT * FROM T WHERE Id = {0}";')).toBe(false);
  });
});

describe('runPatternCheck: comments', () => {
  it('ignores rules mentioned in comments', () => {
    expect(rules('// [AllowAnonymous] was removed here')).toEqual([]);
    expect(rules('/*\n [AllowAnonymous]\n BinaryFormatter\n*/')).toEqual([]);
    expect(rules('[AllowAnonymous] // public health check')).toEqual(['dotnet/allow-anonymous']);
  });
});

describe('withoutComments', () => {
  it('keeps comment markers inside strings', () => {
    expect(withoutComments(['var url = "http://x" + id; // note'], false)).toEqual(['var url = "http://x" + id; ']);
  });

  it('handles # comments only for Ruby and PHP, and keeps Ruby interpolation', () => {
    expect(withoutComments(['x = "#{a}" # note'], true)).toEqual(['x = "#{a}" ']);
    expect(withoutComments(['#region Setup'], false)).toEqual(['#region Setup']);
  });
});
