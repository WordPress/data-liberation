# WordPress to WordPress

There are three ways to move a WordPress site. Choose by what you need at the other end, and by the access you have to your current host.

| You want | Use | What moves |
|---|---|---|
| The whole site, and your host gives you SSH access | [WordPress Studio](#copy-the-whole-site-with-wordpress-studio) | Content, media, settings, themes, and plugins |
| The whole site, without SSH access | [Reprint](#copy-the-whole-site-with-reprint) | Files and database: content, media, users, settings, themes, and plugins |
| Your content in a site that already exists | [Export and import](#move-only-the-content) | Posts, pages, comments, categories, tags, menus, and media |

If your new host offers its own migration tool, check that first. It may do the whole move for you.

## Copy the whole site with WordPress Studio

[WordPress Studio](https://wordpress.studio/) is a free desktop app. It can copy a site from any host you can reach over SSH, a secure connection to the server, and then publish the copy to another host. SSH support is in beta.

You need:

- SSH access to your current host with a key, not a password. Many hosts let you add a key in their control panel. If the key has a passphrase, load it in `ssh-agent` first.
- The folder on the server that contains `wp-config.php`, such as `/var/www/html`.
- A single site. Studio can't copy a multisite network.

### Step 1: Copy the site to your computer

1. In Studio, choose **Add site**, then **Existing site**, then **Use SSH…**.
2. Under **Host**, choose your server. If it isn't listed, choose **Add SSH host…** and enter its details.
3. Enter the **WordPress folder** and choose **Find site**.
4. Check that it's the right site, choose **Work locally**, and finish the setup.

### Step 2: Check the copy

Look at a few pages and images, and try the plugins your site depends on.

### Step 3: Publish it to your new host

The new host needs SSH access and WordPress already installed.

1. In Studio, choose **Publish**, then **Publish somewhere else**, and connect the new host over SSH.
2. **Check the destination before you publish.** Your old site is connected too, and publishing replaces the database, plugins, and themes at the destination.
3. Publish, then check the new site before you switch your domain.

User accounts aren't published, so create them on the new site first. Posts by anyone without an account there are credited to its first administrator.

## Copy the whole site with Reprint

[Reprint](https://wordpress.org/plugins/reprint/) is a free plugin and command-line tool from the WordPress project. It copies a site in small parts, so a large site doesn't need one huge backup file, and an interrupted copy can continue where it stopped.

You need:

- An administrator account on the site you're moving, and an `https://` address for it.
- A terminal and PHP 7.4 or newer on the computer receiving the copy. See the [full requirements](https://developer.wordpress.org/reprint/getting-started/requirements/).

### Step 1: Install the plugin on your current site

Go to **Plugins > Add New Plugin**, search for **Reprint**, then install and activate it. Open **Tools > Reprint Server** and leave that screen open.

### Step 2: Start the copy

On the computer receiving the copy, run these commands with your site's address in place of `https://example.com`:

```sh
mkdir my-site-copy
cd my-site-copy
curl -fL https://plugins.svn.wordpress.org/reprint/downloads/reprint.phar -o reprint.phar
php reprint.phar pull https://example.com \
  --state-dir=./state --fs-root=./files \
  --target-engine=sqlite --new-site-url=http://localhost:8881
```

The first run prints a Migration Token and stops. Paste the token into the **Reprint Server** screen and choose **Authorize client**.

### Step 3: Run the same `pull` command again

This time it copies the site and starts it on your computer. If the connection drops, run the command again to continue.

### Step 4: Check the copy

Open http://localhost:8881. Look at a few pages and images, then sign in at `/wp-admin/` with your usual account. The copy can still send email or take payments through your live accounts, so turn those off before testing them.

Keep the `my-site-copy` folder private. It contains your whole database. Once the copy is finished, reopen it with `bash state/runtime/start.sh`. Running `pull` again replaces the copy's database, including any changes you made there.

### Step 5: Move it to your new host

Follow [Move to another host](https://developer.wordpress.org/reprint/guides/move-to-another-host/) to run the copy on the new server and switch your domain. You need to be able to run PHP commands on that server. If you can't, ask the host to move the site for you.

Keep the old site until you have checked the new one. Reprint doesn't change your domain or delete anything from the old site.

Something not working? See [what Reprint does not do](https://developer.wordpress.org/reprint/understand-reprint/limitations/), its [troubleshooting guide](https://developer.wordpress.org/reprint/guides/troubleshooting/), or the [support forum](https://wordpress.org/support/plugin/reprint/). For a multisite network, see [Move one site out of a network](https://developer.wordpress.org/reprint/guides/multisite/).

## Move only the content

WordPress can export your content to a file and import it into another site. Your theme, plugins, and settings don't move, so set those up on the new site first.

### Step 1: Export your site

The first step is to export your content from the source site (the existing site you want to move). You can do that by going to **Tools > Export** in the admin menu of your site.

![](https://wordpress.org/documentation/files/2019/01/tools-export-screen.png)

By default the tool will export *all* content from your site - including posts, pages, comments, custom fields, terms, navigation menus, and custom posts. 

**Choose All content if you want your media to be imported too.**

Selecting one of the other options will export *only* that content from the site. It will also introduce further options to filter *which* items of content to include. [You can find out more about these filtering options in the WordPress Support Documentation](https://wordpress.org/documentation/article/tools-export-screen/#filters-and-other-options).

When the 'Download Export File' button is clicked, the export will be prepared and then downloaded as `WXR` file - which is an XML file that WordPress uses for importing and exporting content. 

### Step 2: Install the WordPress Importer

In your *new* site you can start the import by going to Tools > Import. 

![](../assets/import_screen_install_wordpress.png)

Click the 'Install Now' link on the Wordpress Importer, and then click 'Run Importer' once the installation is complete.

### Step 3: Upload your WXR file

Click 'Choose File' then locate and select the WXR that you downloaded from the original site. Then click 'Upload File and Import'.

![](../assets/import_wordpress_upload_file.png)

### Step 4: Select your import options

Once the file is uploaded you will be given some options on how to handle the data while importing:

* You can choose to add new users, or select existing ones, in order to assign content to them.
* You can choose to download and import media attachments related to the content being imported.

**A note on importing attachments:** The original site will need to be publicly accessible in order to download the attachments from it.

![](../assets/import_wordpress_assign_authors.png)

### That's it!

The import process may take a little time - but be patient. You'll be notified once it is complete and then you can check your pages, posts, and other post types to check the content is there!



### Troubleshooting

Something didn’t work as expected? Here are some next steps to try.
You can also always [ask for assistance in the Support Forums](https://wordpress.org/support/plugin/wordpress-importer/?view=all).

#### WXR file is too big to upload
Some hosts will have a file upload limit which is lower than the size of your WXR file. You can contact your host for assistance with raising this limit.

#### 'Out of Memory' errors
If the file you’re importing is too large, your server may run out of memory when you import it. If this happens, you’ll see an error like `Fatal error: Allowed memory size of 8388608 bytes exhausted.`

If you have sufficient permissions on the server, you can edit the php.ini file to increase the available memory. Alternatively, you could ask your hosting provider to do this. Otherwise, you can edit your import file and save it as several smaller files, then import each one.

#### Partial imports
If your import process fails, it still may create some content. When you resolve the error and try again, you may create duplicate data. Review your site after a failed import and remove records as necessary to avoid this.
