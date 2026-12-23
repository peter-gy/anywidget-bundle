"""Serve the installed fixture wheel through marimo."""

import marimo

app = marimo.App()


@app.cell
def _():
    import json

    import marimo as mo
    from e2e_widget import SecondBuild, Widget, traffic

    views = int(mo.query_params().get("views", "1"))
    return SecondBuild, Widget, json, mo, traffic, views


@app.cell
def _(mo):
    replace = mo.ui.button(label="Replace first", value=0, on_click=lambda value: value + 1)
    report = mo.ui.button(label="Report", value=0, on_click=lambda value: value + 1)
    mo.hstack([replace, report])
    return replace, report


@app.cell
def _(Widget, replace):
    # Opened before the other models, so it carries the initial load.
    first = Widget(label=f"first-{replace.value}")
    first
    return (first,)


@app.cell
def _(SecondBuild, Widget, mo, views):
    # Stays independent of first, whose replacement must leave these models alone.
    others = [Widget(label=f"other-{index}") for index in range(views - 1)]
    second_build = SecondBuild(label="second-build")
    mo.vstack([*others, second_build])
    return others, second_build


@app.cell
def _(first, json, mo, others, report, second_build, traffic):
    mo.stop(not report.value)
    mo.md(
        "REPORT "
        + json.dumps(
            {
                "first": traffic([first]),
                "others": traffic(others),
                "second_build": traffic([second_build]),
                "states": [w.bundle_status["state"] for w in [first, *others, second_build]],
            }
        )
    )
    return


if __name__ == "__main__":
    app.run()
