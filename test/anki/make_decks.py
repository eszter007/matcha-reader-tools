#!/usr/bin/env python3
"""Builds the Anki test packages for anki.html's tests, with the Anki library: basic, reversed,
cloze, furigana filters, conditionals, type-in, images, studied and suspended cards and a subdeck,
exported in Anki's current format (zstd, schema 18) and in the legacy format. Beside them go the
deck files that matcha-anki-server's add-on writes for the same collection, as references.

    python3 test/anki/make_decks.py <out dir> <matcha-anki-server checkout>
"""
import importlib
import io
import json
import os
import sys
import types

from PIL import Image

from anki.collection import Collection
from anki.import_export_pb2 import ExportAnkiPackageOptions

OUT = sys.argv[1]
os.makedirs(OUT, exist_ok=True)
dot = io.BytesIO()
Image.new("L", (3, 2), 0).save(dot, format="PNG")
PNG = dot.getvalue()

path = os.path.join(OUT, "build.anki2")
if os.path.exists(path):
    os.remove(path)
col = Collection(path)
col.media.write_data("dog.png", PNG)
col.media.write_data("a b&c.png", PNG)
webp = io.BytesIO()
Image.new("RGBA", (640, 320), (200, 40, 40, 255)).save(webp, format="WEBP")
col.media.write_data("photo.webp", webp.getvalue())
wide = Image.new("RGB", (613, 401))
wide.putdata([(x * 255 // 613, y * 255 // 401, (x * y) % 256) for y in range(401) for x in range(613)])
buffer = io.BytesIO()
wide.save(buffer, format="PNG")
col.media.write_data("wide.png", buffer.getvalue())

vocab = col.decks.id("Vocab")
sub = col.decks.id("Vocab::Verbs")
other = col.decks.id("Grammar")


def add(model_name, deck, **fields):
    note = col.new_note(col.models.by_name(model_name))
    for k, v in fields.items():
        note[k] = v
    col.add_note(note, deck)
    return note


add("Basic", vocab, Front="犬", Back='dog <img src="dog.png"> <img src="photo.webp"> <img src="a b&amp;c.png">')
add("Basic (and reversed card)", vocab, Front="猫", Back="cat<br>a small animal")
add("Basic", sub, Front="食べる", Back="to eat [sound:taberu.mp3]")
add("Cloze", other, Text="{{c1::東京::capital}} is in {{c2::Japan}}. {{c1::Kyoto}} too.", **{"Back Extra": "extra"})
add("Basic (type in the answer)", other, Front="水", Back="みず")

# A note type with filters and conditionals.
m = col.models.new("Rich")
for name in ("Word", "Reading", "Meaning", "Note"):
    col.models.add_field(m, col.models.new_field(name))
t = col.models.new_template("Card 1")
t["qfmt"] = '<div class="w">{{Word}}</div>{{#Note}}<p class="n">{{text:Note}}</p>{{/Note}}{{^Note}}<p>no note</p>{{/Note}}'
t["afmt"] = ('{{FrontSide}}<hr id=answer><div>{{furigana:Reading}}</div><div>{{kana:Reading}}</div>'
             '<div>{{kanji:Reading}}</div>{{hint:Meaning}}<button onclick="x()">menu</button>'
             '<script>var a = 1 < 2;</script><a href="#" onclick="go()">go</a><span style="color: red">{{Meaning}}</span>'
             '<img src="a b&amp;c.png">{{Tags}} {{Deck}} {{Subdeck}} {{Card}} {{Type}}')
col.models.add_template(m, t)
m["css"] = ".card { font-size: 20px; }\n.w { font-weight: bold; }"
col.models.add(m)
note = add("Rich", vocab, Word="日本語", Reading="日本語[にほんご]を 勉強[べんきょう]", Meaning="Japanese &amp; more",
           Note="<b>bold</b> note")
note.tags = ["jlpt", "n5"]
col.update_note(note)
add("Rich", vocab, Word="空", Reading="空[そら]", Meaning="sky", Note="")

# Fixed picture widths, CSS that cannot apply, and one of the add-on's own note types.
m = col.models.new("Styled")
for name in ("Word", "Pic"):
    col.models.add_field(m, col.models.new_field(name))
t = col.models.new_template("Card 1")
t["qfmt"] = "<div class=a>{{Word}}</div><div class=b></div><!-- note --><input id=x>{{Pic}}"
t["afmt"] = "{{FrontSide}}<hr id=answer><div style='visibility: hidden'>x<br>y</div><b hidden>z</b>fine"
col.models.add_template(m, t)
m["css"] = ("/* c */ @import url(x.css); .card, .nightMode .card { color: red;\n font-size: 20px }\n.zz, .a:not(.q) { margin: 0 }"
            "@media (max-width: 500px) { .a { color: blue } .no { x: y } } @font-face { font-family: x } img { max-width: 150px }")
col.models.add(m)
add("Styled", vocab, Word="one", Pic='<img src="wide.png"><img src=wide.png width=40><img style="height: 30px" src="wide.png">')
m = col.models.new("Matcha sentence")
for name in ("Word", "Sentence"):
    col.models.add_field(m, col.models.new_field(name))
t = col.models.new_template("Card 1")
t["qfmt"], t["afmt"] = "{{Word}}", "{{Sentence}}"
col.models.add_template(m, t)
col.models.add(m)
add("Matcha sentence", vocab, Word="海", Sentence="海を<b>見る</b>")

# Progress: two studied cards, one suspended.
col.set_config("fsrs", True)
for query, ease in (("Front:犬", 4), ("Front:食べる", 3)):
    card = col.get_card(col.find_cards(query)[0])
    card.start_timer()
    col.sched.answerCard(card, ease)
col.sched.suspend_cards(col.find_cards("Front:猫 card:2"))

package = types.ModuleType("addon")
package.__path__ = [os.path.join(sys.argv[2], "addon", "flashcards_plugin_sync"), sys.argv[2]]
sys.modules["addon"] = package
deck_file = importlib.import_module("addon.deck_file")
from addon.matcha_anki_server.api import Api  # noqa: E402

api = Api(col.path, None, col=col)
for deck in ("Vocab", "Grammar"):
    deck_file.write_deck(api, col.decks.id(deck), os.path.join(OUT, deck + ".deck"))
# Pixels for the picture check: node has no PNG decoder.
wide = Image.open(os.path.join(col.media.dir(), "wide.png")).convert("RGBA")
with open(os.path.join(OUT, "wide.rgba"), "wb") as f:
    f.write(wide.tobytes())
stems = ["A::B/C: d?", "...", "日本語", "日" * 200, " x . ", "a\tb"]
with open(os.path.join(OUT, "stems.json"), "w") as f:
    json.dump([[s, deck_file.file_stem(s)] for s in stems], f)

for legacy, name in ((False, "test.apkg"), (True, "test-legacy.apkg")):
    col.export_anki_package(out_path=os.path.join(OUT, name),
                            options=ExportAnkiPackageOptions(with_scheduling=True, with_deck_configs=False,
                                                             with_media=True, legacy=legacy), limit=None)
col.close()
print("wrote", OUT)
