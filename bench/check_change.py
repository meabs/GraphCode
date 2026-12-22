"""Scores one code change made by bench/changes.mjs, without using the graph.

    python check_change.py <task> <folder holding django/ and wagtail/>

Prints JSON: how many of the places that had to change did, and what was missed
or broken. Run it with a Python that has Wagtail's dependencies installed.
"""
import ast
import json
import pathlib
import subprocess
import sys

task, root = sys.argv[1], pathlib.Path(sys.argv[2]).resolve()


def shipped():
    for top in ("django/django", "wagtail/wagtail"):
        for path in sorted((root / top).rglob("*.py")):
            rel = path.relative_to(root)
            if not {"tests", "test", "conf"} & set(rel.parts[2:-1]):
                yield rel, path.read_text()


OVERRIDES = {"override": ("get_context", "renderer"), "listviews": ("get_queryset", "for_export")}

missed, done, broken, trees = [], [], [], []
for rel, source in shipped():
    try:
        trees.append((rel, ast.parse(source)))
    except SyntaxError as e:
        broken.append(f"{rel}: {e}")


def mark(ok, place):
    (done if ok else missed).append(place)


def callee(call):
    f = call.func
    return f.attr if isinstance(f, ast.Attribute) else getattr(f, "id", "")


def functions(name):
    for rel, tree in trees:
        for cls in ast.walk(tree):
            for f in getattr(cls, "body", []) if isinstance(cls, (ast.ClassDef, ast.Module)) else []:
                if isinstance(f, ast.FunctionDef) and f.name == name:
                    yield rel, getattr(cls, "name", ""), f


if task == "keyword":
    # url_has_allowed_host_and_scheme(url, allowed_hosts, *, require_https)
    name = "url_has_allowed_host_and_scheme"
    for rel, _, f in functions(name):
        names = [a.arg for a in f.args.kwonlyargs]
        ok = "require_https" in names and f.args.kw_defaults[names.index("require_https")] is None
        mark(ok, f"{rel}: definition")
    for rel, tree in trees:
        for n in ast.walk(tree):
            if isinstance(n, ast.Call) and callee(n) == name:
                mark(any(k.arg == "require_https" for k in n.keywords) and len(n.args) <= 2, f"{rel}:{n.lineno}")

elif task == "rename":
    # Paginator.get_page -> get_page_or_last. Wagtail's API has its own, unrelated get_page.
    for rel, cls, f in functions("get_page_or_last"):
        mark(cls == "Paginator", f"{rel}: definition")
    for rel, cls, f in functions("get_page"):
        if cls == "Paginator":
            missed.append(f"{rel}: old definition still there")
    own = [rel for rel, _, _ in functions("get_page") if rel.parts[0] == "wagtail"]
    if len(own) != 2:
        broken.append("Wagtail's own get_page functions were changed")
    for rel, tree in trees:
        for n in ast.walk(tree):
            if isinstance(n, ast.Call) and isinstance(n.func, ast.Attribute) and ast.unparse(n.func.value) == "paginator":
                if n.func.attr in ("get_page", "get_page_or_last"):
                    mark(n.func.attr == "get_page_or_last", f"{rel}:{n.lineno}")

elif task in OVERRIDES:
    # An existing method gains an optional argument, and every override accepts it and
    # passes it on. overrides.json lists the classes. It comes from importing both projects
    # and reading each class's method resolution order, plus one widget mixin that only
    # becomes a widget in projects built on Django.
    method, arg = OVERRIDES[task]
    known = json.loads((pathlib.Path(__file__).parent / "overrides.json").read_text())[task]
    for rel, cls, f in functions(method):
        place = f"{rel}:{cls}"
        takes = arg in [a.arg for a in f.args.args + f.args.kwonlyargs]
        if place not in known:
            if takes:
                broken.append(f"{place} is unrelated but was changed")
            continue
        known.remove(place)
        calls = [n for n in ast.walk(f) if isinstance(n, ast.Call) and callee(n) == method and ast.unparse(n.func).startswith("super(")]
        given = [any(k.arg in (arg, None) for k in n.keywords) or any(ast.unparse(a) == arg for a in n.args) for n in calls]
        # This mixin also serves edit and delete views, whose parent does not take the
        # argument. Passing it on only for list views is right, so one such call is enough.
        passes = any(given) if cls == "TokenManagementQuerysetMixin" else all(given)
        mark(takes and passes, place)
    missed += known
    if task == "override":
        render = next(f for rel, cls, f in functions("render") if cls == "Widget" and str(rel) == "django/django/forms/widgets.py")
        call = next(n for n in ast.walk(render) if isinstance(n, ast.Call) and callee(n) == method)
        mark("renderer" in ast.unparse(call), "Widget.render")

# Both projects must still import.
smoke = """
import sys; sys.path[:0] = [%r, %r]
from django.conf import settings
settings.configure(INSTALLED_APPS=["django.contrib.auth", "django.contrib.contenttypes", "django.contrib.sessions",
  "django.contrib.messages", "django.contrib.admin", "taggit", "modelcluster", "rest_framework", "wagtail", "wagtail.admin",
  "wagtail.documents", "wagtail.images", "wagtail.users", "wagtail.search", "wagtail.sites", "wagtail.snippets",
  "wagtail.contrib.forms", "wagtail.contrib.table_block", "wagtail.contrib.simple_translation"],
  DATABASES={"default": {"ENGINE": "django.db.backends.sqlite3", "NAME": ":memory:"}}, SECRET_KEY="x",
  WAGTAIL_SITE_NAME="x", STATIC_URL="/s/", TEMPLATES=[{"BACKEND": "django.template.backends.django.DjangoTemplates", "APP_DIRS": True}])
import django; django.setup()
import django.contrib.admin.options, django.contrib.auth.views, wagtail.admin.views.chooser, wagtail.admin.views.workflows
from django import forms
from wagtail.admin.widgets import AdminDateInput, AdminTagWidget
for w in (forms.TextInput(), forms.SplitDateTimeWidget(), forms.SelectDateWidget(), forms.CheckboxInput(), AdminDateInput()):
    w.render("n", None)
""" % (str(root / "django"), str(root / "wagtail"))
run = subprocess.run([sys.executable, "-W", "ignore", "-c", smoke], capture_output=True, text=True)
if run.returncode:
    broken.append("import or render fails: " + run.stderr.strip().splitlines()[-1])

print(json.dumps({"done": len(done), "missed": missed, "broken": broken, "score": round(len(done) / max(1, len(done) + len(missed)), 3)}))
